use crate::models::{LocalWallpaper, MarketStatus};
use crate::{
    AppState, bing_api, download_manager, get_effective_mkt, notification, runtime_state, storage,
    wallpaper_manager,
};
use chrono::Local;
use log::{error, info, warn};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// 列表刷新可能在上一批补图期间再次发生。按完整目标路径登记排队和下载中的图片。
#[derive(Default)]
pub(crate) struct PendingRepairs(Mutex<HashSet<PathBuf>>);

struct Repair<'a> {
    target: PathBuf,
    pending: &'a PendingRepairs,
}

impl PendingRepairs {
    fn reserve(&self, target: PathBuf) -> Option<Repair<'_>> {
        let mut pending = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if !pending.insert(target.clone()) {
            return None;
        }
        Some(Repair {
            target,
            pending: self,
        })
    }
}

impl Drop for Repair<'_> {
    fn drop(&mut self) {
        self.pending
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.target);
    }
}

/// 每完成一张就核对该日期的旧名。后续请求慢、失败或应用退出均不应拖住已完成的图片。
pub(crate) async fn redownload_missing_wallpapers(
    missing_wallpapers: Vec<String>,
    wallpaper_dir: PathBuf,
    market: String,
    app: tauri::AppHandle,
) {
    let state = app.state::<AppState>();
    let pending: Vec<_> = missing_wallpapers
        .into_iter()
        .filter_map(|name| {
            let repair = state.pending_repairs.reserve(wallpaper_dir.join(&name))?;
            Some((name, repair))
        })
        .collect();
    if pending.is_empty() {
        return;
    }
    info!(target: "commands", "开始重新下载 {} 张缺失的壁纸", pending.len());

    for (file_name, repair) in pending {
        let same_directory = *state.wallpaper_directory.lock().await == wallpaper_dir;
        if !same_directory || get_effective_mkt(&state).await != market {
            break;
        }
        // 其他请求可能已把这张图合并到另一市场，不能按排队时的旧名再创建一份。
        let Ok((wallpaper, false)) =
            storage::wallpaper_for_file(&wallpaper_dir, &repair.target, &market).await
        else {
            continue;
        };
        // 如果 urlbase 为空，无法重新下载
        if wallpaper.urlbase.is_empty() {
            warn!(target: "commands", "壁纸缺少 urlbase 信息，无法重新下载: {}", wallpaper.end_date);
            let _ = app.emit("image-download-failed", &file_name);
            continue;
        }

        // 构建完整的图片 URL
        let image_url = bing_api::get_wallpaper_url(&wallpaper.urlbase, "UHD");

        match download_manager::download_image(&image_url, &repair.target).await {
            Ok(()) => {
                info!(target: "commands", "成功重新下载壁纸: {}", repair.target.display());
                if crate::image_migration::finish(&app, &wallpaper_dir, Some(&wallpaper.end_date))
                    .await
                {
                    let _ = app.emit("wallpaper-updated", ());
                } else {
                    let _ = app.emit("image-downloaded", &file_name);
                }
            }
            Err(e) => {
                let _ = app.emit("image-download-failed", &file_name);
                error!(target: "commands", "重新下载壁纸失败 {}: {}", wallpaper.end_date, e);
            }
        }
    }
}

/// 单次更新循环：下载、保存、清理、可选应用最新壁纸（含重试与共享客户端）
pub(crate) async fn run_update_cycle(app: &AppHandle) {
    run_update_cycle_internal(app, false).await;
}

/// 应用最新壁纸（如果需要）
/// 只有在 auto_update 设置开启时才会自动应用
async fn apply_latest_wallpaper_if_needed(app: &AppHandle, state: &AppState, wallpaper_dir: &Path) {
    // 与手动设置排队，在锁内读取手动记录，避免自动任务覆盖刚刚生效的用户选择。
    let _apply = state.wallpaper_apply_lock.lock().await;
    let should_apply = state.settings.lock().await.auto_update;
    if !should_apply {
        return;
    }
    let mkt = get_effective_mkt(state).await;

    let Ok(index) = storage::get_index_snapshot(wallpaper_dir).await else {
        return;
    };
    let latest_wallpapers = index.get_wallpapers_for_mkt(&mkt);
    if let Some(first) = latest_wallpapers.first() {
        // 检查用户是否手动设置过壁纸，且当前最新壁纸和手动设置时的最新壁纸相同
        let runtime_state = runtime_state::load_runtime_state(app).unwrap_or_default();
        if runtime_state
            .manually_set_latest_wallpapers
            .get(&mkt)
            .is_some_and(|manually_set_end_date| manually_set_end_date == &first.end_date)
        {
            info!(
                target: "update",
                "跳过自动应用：当前 mkt ({}) 的最新壁纸 ({}) 和用户手动设置时的最新壁纸相同",
                mkt,
                first.end_date
            );
            return;
        }

        let path = wallpaper_dir.join(index.image_name(first, &mkt, false));

        // macOS 需重新检查各显示器的方向和实际壁纸。缓存的横图路径无法区分
        // 竖图已成功应用与上次下载失败时临时使用横图，系统层会跳过已匹配的屏幕。
        #[cfg(windows)]
        if state.current_wallpaper_path.lock().await.as_ref() == Some(&path) {
            return;
        }
        if let Err(e) =
            download_manager::download_wallpaper_if_needed(&path, wallpaper_dir, app).await
        {
            error!(target: "update", "按需下载壁纸失败: {e}，跳过设置壁纸");
            return;
        }
        let orientations = match wallpaper_manager::get_screen_orientations(app).await {
            Ok(screens) => screens,
            Err(e) => {
                error!(target: "update", "无法读取屏幕方向: {e}");
                return;
            }
        };
        let portrait_path = if orientations.iter().any(|s| s.is_portrait) {
            let file = wallpaper_dir.join(index.image_name(first, &mkt, true));
            match download_manager::download_wallpaper_if_needed(&file, wallpaper_dir, app).await {
                Ok(()) => Some(file),
                Err(e) => {
                    warn!(target: "update", "按需下载竖屏壁纸失败: {e}，将使用横屏壁纸");
                    None
                }
            }
        } else {
            None
        };

        let auto_update = state.settings.lock().await.auto_update;
        let current_dir = state.wallpaper_directory.lock().await.clone();
        if !auto_update || current_dir != wallpaper_dir || get_effective_mkt(state).await != mkt {
            return;
        }
        if let Err(e) =
            wallpaper_manager::set_wallpaper(app, state, &path, portrait_path.as_deref()).await
        {
            error!(target: "update", "设置壁纸失败: {e}");
        }
    }
}

/// 带重试的 Bing 图片获取
async fn fetch_bing_images_with_retry(mkt: &str) -> Option<bing_api::BingFetchResult> {
    let mut result_opt = None;
    const MAX_RETRIES: u32 = 3;
    const MAX_BACKOFF_SECS: u64 = 16; // 最大延迟 16 秒

    info!(target: "update", "开始获取 Bing 图片（市场代码: {}, 最大重试次数: {}）", mkt, MAX_RETRIES);

    for attempt in 0..MAX_RETRIES {
        info!(target: "update", "Bing API 请求第 {} 次尝试（共 {} 次）", attempt + 1, MAX_RETRIES);

        match bing_api::fetch_bing_images(8, 0, mkt).await {
            Ok(v) => {
                info!(target: "update", "Bing API 请求成功（第 {} 次尝试）: 获取到 {} 张图片, actual_mkt={:?}", attempt + 1, v.images.len(), v.actual_mkt);
                result_opt = Some(v);
                break;
            }
            Err(e) => {
                if attempt < MAX_RETRIES - 1 {
                    // 优化：限制最大延迟时间，避免等待时间过长
                    let base_backoff = 1 << attempt; // 指数退避：1, 2, 4
                    let backoff = base_backoff.min(MAX_BACKOFF_SECS); // 限制最大 16 秒
                    warn!(target: "update",
                        "获取 Bing 图片失败(第 {} 次): {}，{}s 后重试",
                        attempt + 1,
                        e,
                        backoff
                    );
                    tokio::time::sleep(Duration::from_secs(backoff)).await;
                } else {
                    error!(target: "update",
                        "获取 Bing 图片失败(第 {} 次): {}，已达最大重试次数",
                        attempt + 1,
                        e
                    );
                }
            }
        }
    }

    match &result_opt {
        Some(result) => {
            info!(target: "update", "Bing API 获取完成: 成功获取 {} 张图片", result.images.len());
        }
        None => {
            error!(target: "update", "Bing API 获取失败: 所有重试均失败");
        }
    }

    result_opt
}

/// 下载新壁纸图片并发送原生系统通知。
///
/// 图片下载失败时仍会发送文本通知，通知失败不影响更新循环。
async fn notify_new_wallpaper(
    app: &AppHandle,
    wallpaper_dir: &Path,
    wallpaper: &LocalWallpaper,
    mkt: &str,
    resolved_language: &str,
    click_action: notification::NotificationClickAction,
) -> Result<(), String> {
    let content = notification::build_wallpaper_notification_content(wallpaper, resolved_language);
    let wallpaper_path =
        crate::image_migration::image_path(wallpaper_dir, wallpaper, mkt, false).await?;
    let mut image_path = wallpaper_path.exists().then_some(wallpaper_path.clone());

    if image_path.is_none() && !wallpaper.urlbase.is_empty() {
        let image_url = bing_api::get_wallpaper_url(&wallpaper.urlbase, "UHD");
        match download_manager::download_image(&image_url, &wallpaper_path).await {
            Ok(()) => {
                let _ = app.emit(
                    "image-downloaded",
                    wallpaper_path
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy(),
                );
                image_path = Some(wallpaper_path);
            }
            Err(e) => {
                warn!(
                    target: "notification",
                    "新壁纸通知图片下载失败，将发送文本通知: {}",
                    e
                );
            }
        }
    }

    notification::send_system_notification(
        app.clone(),
        content.title,
        content.body,
        image_path,
        click_action,
    )
    .await
}

/// 内部更新循环实现
/// @param force_update: 是否强制更新（忽略智能检查）
pub(crate) async fn run_update_cycle_internal(app: &AppHandle, force_update: bool) {
    if let Err(e) = try_run_update_cycle(app, force_update).await {
        error!(target: "update", "同步壁纸失败: {e}");
    }
}

/// 只有有效的非空结果才能进入索引、通知和桌面应用流程。
fn validated_metadata(
    images: Vec<crate::models::BingImageEntry>,
    mkt: &str,
) -> Result<Vec<LocalWallpaper>, String> {
    let wallpapers = images
        .into_iter()
        .map(LocalWallpaper::from)
        .filter(|w| {
            storage::valid_cache_key(&w.end_date, mkt) && storage::validate_wallpaper_mkt(w, mkt)
        })
        .collect::<Vec<_>>();
    if wallpapers.is_empty() {
        return Err("Bing 未返回有效壁纸".into());
    }
    Ok(wallpapers)
}

async fn source_is_current(state: &AppState, dir: &Path, request_mkt: &str) -> bool {
    let settings = state.settings.lock().await;
    settings.mkt == request_mkt && *state.wallpaper_directory.lock().await == dir
}

/// 串行执行手动刷新与定时任务。等待期间发生的市场或目录变更在获取锁后重新读取。
async fn try_run_update_cycle(app: &AppHandle, force_update: bool) -> Result<(), String> {
    let state = app.state::<AppState>();
    let _update = state.update_lock.lock().await;
    let (dir, request_mkt, read_mkt) = {
        let settings = state.settings.lock().await;
        let dir = state.wallpaper_directory.lock().await.clone();
        let actual = state.last_actual_mkt.lock().await;
        (
            dir,
            settings.mkt.clone(),
            crate::utils::effective_mkt(actual.as_deref(), &settings.mkt),
        )
    };

    let existing_wallpapers = storage::get_local_wallpapers(&dir, &read_mkt)
        .await
        .map_err(|e| format!("读取壁纸索引失败: {e}"))?;

    if !force_update && !existing_wallpapers.is_empty() {
        let runtime_state = runtime_state::load_runtime_state(app).unwrap_or_default();

        if runtime_state::can_skip_api_request(&runtime_state, &dir, &read_mkt).await {
            info!(target: "update", "使用缓存策略跳过 API 请求，直接使用本地壁纸");
            apply_latest_wallpaper_if_needed(app, &state, &dir).await;
            return Ok(());
        }

        if !runtime_state::should_update_today(&runtime_state) {
            if runtime_state::has_today_wallpaper(&dir, &read_mkt).await {
                info!(target: "update", "跳过更新：今天已更新且本地有今日壁纸");
                apply_latest_wallpaper_if_needed(app, &state, &dir).await;
                return Ok(());
            }
            info!(target: "update", "今天已更新但本地没有今日壁纸，继续更新");
        }

        let mut runtime_state = runtime_state::load_runtime_state(app).unwrap_or_default();
        let _ = runtime_state::update_last_check_time(app, &mut runtime_state);
    } else {
        info!(target: "update", "强制更新或本地没有壁纸，跳过缓存检查");
    }

    storage::ensure_wallpaper_directory(&dir)
        .await
        .map_err(|e| format!("创建壁纸目录失败: {e}"))?;
    let fetch_result = fetch_bing_images_with_retry(&request_mkt)
        .await
        .ok_or_else(|| "获取 Bing 壁纸失败，请检查网络后重试".to_string())?;
    let save_mkt = fetch_result
        .actual_mkt
        .unwrap_or_else(|| request_mkt.clone());
    let metadata_list = validated_metadata(fetch_result.images, &save_mkt)?;
    let existing_for_save_mkt = if read_mkt == save_mkt {
        existing_wallpapers
    } else {
        storage::get_local_wallpapers(&dir, &save_mkt)
            .await
            .map_err(|e| e.to_string())?
    };
    let notification_wallpaper =
        notification::find_new_latest_wallpaper(&metadata_list, &existing_for_save_mkt).cloned();
    let latest_wallpaper_for_portrait = metadata_list.first().cloned();

    // 旧请求只写自己的市场索引。切换设置后不得修改新市场状态、通知或桌面。
    if !source_is_current(&state, &dir, &request_mkt).await {
        return Ok(());
    }
    let result = storage::save_wallpapers_metadata(metadata_list, &dir, &save_mkt)
        .await
        .map_err(|e| format!("保存壁纸索引失败: {e}"))?;
    info!(target: "update", "已保存 {} 条元数据，新增 {} 条", result.validated, result.new_count);
    let (new_wallpaper_notification, resolved_language) = {
        let settings = state.settings.lock().await;
        if settings.mkt != request_mkt || *state.wallpaper_directory.lock().await != dir {
            return Ok(());
        }
        let mut actual = state.last_actual_mkt.lock().await;
        let changed = actual.as_deref().unwrap_or(&request_mkt) != save_mkt;
        let is_mismatch = save_mkt != request_mkt;
        *actual = is_mismatch.then(|| save_mkt.clone());
        *state.last_update_time.lock().await = Some(Local::now());
        if let Ok(mut runtime) = runtime_state::load_runtime_state(app) {
            runtime.last_actual_mkt = actual.clone();
            if let Err(e) = runtime_state::update_last_successful_time(app, &mut runtime) {
                warn!(target: "update", "持久化实际市场和最后同步时间失败: {}", e);
            }
        }
        if changed {
            let status = MarketStatus {
                requested_mkt: request_mkt.clone(),
                effective_mkt: save_mkt.clone(),
                is_mismatch,
            };
            if let Err(e) = app.emit("mkt-status-changed", &status) {
                warn!(target: "update", "发送 mkt-status-changed 事件失败: {}", e);
            }
        }
        (
            settings.new_wallpaper_notification,
            settings.resolved_language.clone(),
        )
    };
    // 索引已可读，立即刷新列表；无需等待图片下载、通知或系统桌面操作。
    if let Err(e) = app.emit("wallpaper-updated", ()) {
        warn!(target: "update", "通知前端失败: {e}");
    }
    if new_wallpaper_notification
        && let Some(ref wallpaper) = notification_wallpaper
        && let Err(e) = notify_new_wallpaper(
            app,
            &dir,
            wallpaper,
            &save_mkt,
            &resolved_language,
            notification::NotificationClickAction::ShowMainWindow,
        )
        .await
    {
        warn!(target: "notification", "新壁纸系统通知发送失败: {}", e);
    }
    let screen_orientations = wallpaper_manager::get_screen_orientations(app)
        .await
        .unwrap_or_else(|e| {
            warn!(target: "update", "无法读取屏幕方向，跳过预下载竖屏壁纸: {e}");
            Vec::new()
        });
    if screen_orientations.iter().any(|s| s.is_portrait)
        && let Some(ref latest_wallpaper) = latest_wallpaper_for_portrait
        && !latest_wallpaper.urlbase.is_empty()
    {
        let portrait_file_path =
            crate::image_migration::image_path(&dir, latest_wallpaper, &save_mkt, true).await?;

        if !portrait_file_path.exists() {
            let portrait_url = bing_api::get_wallpaper_url(&latest_wallpaper.urlbase, "1080x1920");
            info!(
                target: "update",
                "检测到竖屏显示器，开始下载竖屏壁纸: {}",
                portrait_file_path.display()
            );

            let portrait_path_clone = portrait_file_path.clone();
            let app_clone = app.clone();
            let portrait_dir = dir.clone();
            let date = latest_wallpaper.end_date.clone();
            tauri::async_runtime::spawn(async move {
                match download_manager::download_image(&portrait_url, &portrait_path_clone).await {
                    Ok(()) => {
                        crate::image_migration::after_download(
                            &app_clone,
                            &portrait_dir,
                            Some(&date),
                        )
                        .await;
                        info!(
                            target: "update",
                            "竖屏壁纸下载成功: {}",
                            portrait_path_clone.display()
                        );
                    }
                    Err(e) => {
                        error!(
                            target: "update",
                            "竖屏壁纸下载失败: {}",
                            e
                        );
                    }
                }
            });
        }
    }

    if !source_is_current(&state, &dir, &request_mkt).await {
        return Ok(());
    }
    apply_latest_wallpaper_if_needed(app, &state, &dir).await;

    Ok(())
}

/// 手动刷新时将网络与持久化错误报告给调用方。
#[tauri::command]
pub(crate) async fn force_update(app: tauri::AppHandle) -> Result<(), String> {
    try_run_update_cycle(&app, true).await
}

/// 使用当前市场的最新壁纸发送一条预览通知。
#[tauri::command]
pub(crate) async fn send_test_wallpaper_notification(app: tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let wallpaper_dir = state.wallpaper_directory.lock().await.clone();
    let resolved_language = state.settings.lock().await.resolved_language.clone();
    let mkt = get_effective_mkt(&state).await;
    let wallpaper = storage::get_local_wallpapers(&wallpaper_dir, &mkt)
        .await
        .map_err(|e| format!("读取当前市场壁纸失败: {e}"))?
        .into_iter()
        .next()
        .ok_or_else(|| "当前市场还没有可用于通知预览的壁纸".to_string())?;

    // 预览时窗口已经打开，不必为每次点击持续轮询通知中心的响应。
    let result = notify_new_wallpaper(
        &app,
        &wallpaper_dir,
        &wallpaper,
        &mkt,
        &resolved_language,
        notification::NotificationClickAction::None,
    )
    .await;
    match &result {
        Ok(()) => info!(target: "notification", "预览通知已提交给系统"),
        Err(error) => warn!(target: "notification", "预览通知提交失败: {error}"),
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::BingImageEntry;

    #[test]
    fn repeated_refreshes_reserve_each_repair_once_and_release_cancelled_work() {
        let queue = PendingRepairs::default();
        let first = PathBuf::from("a/20250214_zh-CN.jpg");
        let second = PathBuf::from("b/20250214_zh-CN.jpg");
        let task = queue.reserve(first.clone()).unwrap();
        assert!(queue.reserve(first.clone()).is_none());
        assert!(queue.reserve(second).is_some());
        drop(task);
        assert!(queue.reserve(first).is_some());
    }

    #[test]
    fn empty_invalid_or_wrong_market_responses_cannot_mark_an_update_successful() {
        let mut image = BingImageEntry {
            url: String::new(),
            urlbase: "/th?id=OHR.IMAGE_ZH-CN1234".into(),
            copyright: String::new(),
            copyrightlink: String::new(),
            title: "test".into(),
            startdate: "20240101".into(),
            enddate: "20240102".into(),
        };
        assert!(validated_metadata(Vec::new(), "zh-CN").is_err());
        assert!(validated_metadata(vec![image.clone()], "en-US").is_err());
        assert_eq!(
            validated_metadata(vec![image.clone()], "zh-CN")
                .unwrap()
                .len(),
            1
        );
        image.enddate = "bad".into();
        assert!(validated_metadata(vec![image], "zh-CN").is_err());
    }
}
