use crate::models::AppSettings;
use crate::{AppState, runtime_state, settings_store, storage, tray};
use log::{error, info, warn};
use std::path::PathBuf;
use tauri::AppHandle;
use tauri_plugin_autostart::ManagerExt;

/// 当前构建是否允许启用系统自启动。
///
/// Debug 二进制依赖 Tauri devUrl，脱离 `tauri dev` 的 Vite 服务后启动会加载空白页。
/// 因此默认禁止 debug 构建写入登录项，避免把 `target/debug/... --hidden`
/// 注册为系统自启动。需要专门调试自启动时，可显式设置
/// `BWN_ALLOW_DEBUG_AUTOSTART=1`。
pub(crate) fn can_enable_autostart_for_current_build() -> bool {
    #[cfg(debug_assertions)]
    {
        std::env::var_os("BWN_ALLOW_DEBUG_AUTOSTART").is_some()
    }

    #[cfg(not(debug_assertions))]
    {
        true
    }
}

/// 设置自启动通知标志（如果尚未设置）
///
/// 当用户启用自启动时，macOS 系统会显示通知。
/// 通过这个标志，我们可以记录用户已经看到过系统通知。
///
/// # Arguments
/// * `app` - Tauri app handle
/// * `log_target` - 日志目标（用于区分调用上下文，如 "settings" 或 "startup"）
///
/// # 测试覆盖
/// 此函数依赖于 Tauri AppHandle，难以直接进行单元测试。
/// 但底层逻辑（`runtime_state::load_runtime_state` 和 `runtime_state::save_runtime_state`）
/// 已在 `runtime_state.rs` 模块中有完整的测试覆盖。
pub(crate) fn set_autostart_notification_flag_if_needed(app: &AppHandle, log_target: &str) {
    match runtime_state::load_runtime_state(app) {
        Ok(mut runtime_state) => {
            if !runtime_state.autostart_notification_shown {
                runtime_state.autostart_notification_shown = true;
                if let Err(e) = runtime_state::save_runtime_state(app, &runtime_state) {
                    warn!(target: log_target, "保存自启动通知标志失败: {}", e);
                } else {
                    info!(target: log_target, "已记录自启动通知已显示标志");
                }
            }
        }
        Err(e) => {
            warn!(target: log_target, "加载运行时状态失败，无法记录通知标志: {}", e);
        }
    }
}

/// 获取应用设置
#[tauri::command]
pub(crate) async fn get_settings(
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<AppSettings, String> {
    let mut current = state.settings.lock().await;
    let mut settings = settings_store::load_settings(&app).unwrap_or_else(|e| {
        warn!(target: "settings", "从 store 加载设置失败: {}，使用内存中的设置", e);
        current.clone()
    });

    let autostart_manager = app.autolaunch();
    let is_enabled = autostart_manager
        .is_enabled()
        .map_err(|e| format!("读取自启动状态失败: {}", e))?;

    if is_enabled && !can_enable_autostart_for_current_build() {
        info!(
            target: "settings",
            "Debug 构建检测到系统已启用自启动（通常来自已安装的正式版），当前仅同步显示系统状态"
        );
    }

    settings.launch_at_startup = is_enabled;

    settings.compute_resolved_language();
    settings.normalize_mkt();

    *current = settings.clone();

    Ok(settings)
}

#[tauri::command]
pub(crate) async fn update_settings(
    new_settings: AppSettings,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let mut settings = state.settings.lock().await;

    let mut new_settings = new_settings;
    new_settings.normalize_language();
    new_settings.compute_resolved_language();
    new_settings.normalize_mkt();

    let old_language = settings.language.clone();
    let old_mkt = settings.mkt.clone();
    let source_changed =
        settings.save_directory != new_settings.save_directory || new_settings.mkt != old_mkt;
    let _library = if source_changed {
        Some(
            state
                .library_lock
                .try_lock()
                .map_err(|_| "REPAIR_IN_PROGRESS")?,
        )
    } else {
        None
    };

    let autostart_manager = app.autolaunch();
    let current_autostart_enabled = autostart_manager.is_enabled().unwrap_or_else(|e| {
        warn!(target: "settings", "读取当前自启动状态失败: {}，假设为未启用", e);
        false
    });

    if new_settings.launch_at_startup != current_autostart_enabled {
        #[cfg(all(debug_assertions, feature = "native-e2e"))]
        if crate::native_e2e::enabled(app.config()) {
            return Err("Native E2E cannot modify login items".into());
        }

        if new_settings.launch_at_startup {
            if !can_enable_autostart_for_current_build() {
                return Err("Debug 构建禁止启用开机自启动，请使用正式版启用该功能".to_string());
            }

            autostart_manager
                .enable()
                .map_err(|e| format!("启用开机自启动失败: {}", e))?;

            set_autostart_notification_flag_if_needed(&app, "settings");
        } else {
            autostart_manager
                .disable()
                .map_err(|e| format!("禁用开机自启动失败: {}", e))?;
        }
    }

    let directory = match &new_settings.save_directory {
        Some(dir) => PathBuf::from(dir),
        None => storage::get_default_wallpaper_directory().map_err(|e| e.to_string())?,
    };
    settings_store::save_settings(&app, &new_settings)
        .map_err(|e| format!("保存设置到 store 失败: {}", e))?;
    // 在同一把设置锁内发布市场和目录，避免旧的网络响应在切换过程中回写。
    if source_changed {
        *state.last_update_time.lock().await = None;
    }
    *state.wallpaper_directory.lock().await = directory;
    *settings = new_settings.clone();

    if source_changed {
        info!(target: "settings", "市场或目录已切换，清空 last_actual_mkt");
        *state.last_actual_mkt.lock().await = None;
        if let Ok(mut runtime_state) = runtime_state::load_runtime_state(&app) {
            runtime_state.last_actual_mkt = None;
            runtime_state.last_check_time = None;
            runtime_state.last_successful_update = None;
            if let Err(e) = runtime_state::save_runtime_state(&app, &runtime_state) {
                warn!(target: "settings", "持久化清空 last_actual_mkt 失败: {}", e);
            }
        }
    }

    state
        .settings_tx
        .send(new_settings.clone())
        .map_err(|e| format!("广播设置失败: {e}"))?;

    drop(settings);

    if new_settings.language != old_language {
        info!(target: "settings", "语言从 {} 切换到 {}，更新托盘菜单", old_language, new_settings.language);
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = tray::update_tray_menu(&app_clone).await {
                error!(target: "settings", "更新托盘菜单失败: {e}");
                warn!(target: "settings", "托盘菜单更新失败，可能需要重启应用");
            } else {
                info!(target: "settings", "托盘菜单更新成功");
            }
        });
    }

    Ok(())
}
