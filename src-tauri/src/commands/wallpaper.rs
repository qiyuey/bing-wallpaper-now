use crate::models::LocalWallpaper;
use crate::{
    AppState, download_manager, get_effective_mkt, runtime_state, storage, update_cycle,
    wallpaper_manager,
};
use log::{error, info, warn};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

/// 下载后再次校验，避免已存在的链接指向壁纸目录外。
fn checked_image_path(directory: &Path, path: &Path) -> Result<PathBuf, String> {
    let target = path
        .canonicalize()
        .map_err(|e| format!("无法解析目标路径: {e}"))?;
    if target.parent() != Some(directory)
        || target.file_name() != path.file_name()
        || !target.is_file()
    {
        return Err("目标必须是壁纸目录中的普通图片文件".into());
    }
    Ok(target)
}

/// 校验当前市场的索引和目录，再按需下载横屏原图。
async fn prepare_landscape(
    app: &AppHandle,
    directory: &Path,
    mkt: &str,
    path: &Path,
) -> Result<(LocalWallpaper, PathBuf), String> {
    let (wallpaper, portrait) = storage::wallpaper_for_file(directory, path, mkt)
        .await
        .map_err(|e| e.to_string())?;
    if portrait {
        return Err("请指定横屏壁纸文件".into());
    }
    let target = directory.join(path.file_name().ok_or("无效的壁纸路径")?);
    download_manager::download_wallpaper_if_needed(&target, directory, app).await?;
    Ok((wallpaper, checked_image_path(directory, &target)?))
}

/// 重试下载当前市场的壁纸，不改变系统桌面或手动设置记录。
#[tauri::command]
pub(crate) async fn retry_wallpaper_download(
    file_path: String,
    state: tauri::State<'_, AppState>,
    app: AppHandle,
) -> Result<(), String> {
    let directory = state.wallpaper_directory.lock().await.clone();
    let directory = directory
        .canonicalize()
        .map_err(|e| format!("无法解析壁纸目录: {e}"))?;
    let mkt = get_effective_mkt(&state).await;
    let (wallpaper, _) = prepare_landscape(&app, &directory, &mkt, Path::new(&file_path)).await?;
    crate::image_migration::after_download(&app, &directory, Some(&wallpaper.end_date)).await;
    Ok(())
}

/// 按请求顺序设置壁纸，等待系统确认后再返回结果。
#[tauri::command]
pub(crate) async fn set_desktop_wallpaper(
    file_path: String,
    state: tauri::State<'_, AppState>,
    app: AppHandle,
) -> Result<(), String> {
    let _apply = state.wallpaper_apply_lock.lock().await;
    let original_directory = state.wallpaper_directory.lock().await.clone();
    let directory = original_directory
        .canonicalize()
        .map_err(|e| format!("无法解析壁纸目录: {e}"))?;
    let mkt = get_effective_mkt(&state).await;
    let (wallpaper, target) =
        prepare_landscape(&app, &directory, &mkt, Path::new(&file_path)).await?;
    let orientations = wallpaper_manager::get_screen_orientations(&app)
        .await
        .map_err(|e| e.to_string())?;
    let portrait = if orientations.iter().any(|s| s.is_portrait) {
        let file = crate::image_migration::image_path(&directory, &wallpaper, &mkt, true).await?;
        match download_manager::download_wallpaper_if_needed(&file, &directory, &app)
            .await
            .and_then(|()| checked_image_path(&directory, &file))
        {
            Ok(path) => Some(path),
            Err(e) => {
                warn!(target: "wallpaper", "竖屏壁纸不可用，将使用横屏壁纸: {e}");
                None
            }
        }
    } else {
        None
    };

    let current_dir = state.wallpaper_directory.lock().await.clone();
    if current_dir != original_directory || get_effective_mkt(&state).await != mkt {
        return Err("壁纸目录或市场已更改，请重新选择壁纸".into());
    }
    wallpaper_manager::set_wallpaper(&app, &state, &target, portrait.as_deref())
        .await
        .map_err(|e| format!("设置壁纸失败: {e}"))?;

    if let Ok(wallpapers) = storage::get_local_wallpapers(&directory, &mkt).await
        && let Some(latest) = wallpapers.first()
    {
        let mut runtime = runtime_state::load_runtime_state(&app).unwrap_or_default();
        runtime
            .manually_set_latest_wallpapers
            .insert(mkt, latest.end_date.clone());
        if let Err(e) = runtime_state::save_runtime_state(&app, &runtime) {
            warn!(target: "wallpaper", "保存手动设置记录失败: {e}");
        }
    }
    Ok(())
}

/// 获取系统当前桌面壁纸路径。
#[tauri::command]
pub(crate) async fn get_current_wallpaper_path(
    state: tauri::State<'_, AppState>,
    app: AppHandle,
) -> Result<Option<String>, String> {
    let mut current = state.current_wallpaper_path.lock().await;
    match wallpaper_manager::get_current_wallpaper_path(&app).await {
        Ok(Some(path)) => *current = Some(path),
        Ok(None) => {}
        Err(e) => warn!(target: "wallpaper", "读取系统当前壁纸失败: {e}"),
    }
    Ok(current
        .as_ref()
        .filter(|path| path.exists())
        .map(|path| path.to_string_lossy().into_owned()))
}

/// 文件名仅供 IPC 使用，持久化索引中无需重复保存。
#[derive(serde::Serialize)]
pub(crate) struct WallpaperItem {
    #[serde(flatten)]
    wallpaper: LocalWallpaper,
    file_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    legacy_file_name: Option<String>,
}

/// 只检查系统正在使用的旧文件。同一天不同市场的图片不能仅凭日期认定为同一张。
async fn current_legacy_image(
    directory: &Path,
    current: PathBuf,
    wallpapers: &[LocalWallpaper],
    mkt: &str,
) -> Option<(String, String)> {
    let name = current.file_name()?.to_str()?.to_owned();
    let stem = name.strip_suffix(".jpg")?;
    let date = stem.strip_suffix('r').unwrap_or(stem);
    if !storage::valid_cache_key(date, mkt) || current.parent()? != directory.canonicalize().ok()? {
        return None;
    }
    let wallpaper = wallpapers.iter().find(|w| w.end_date == date)?;
    let candidate = crate::image_migration::image_path(directory, wallpaper, mkt, date != stem)
        .await
        .ok()?;
    let same = tokio::task::spawn_blocking(move || storage::identical_images(&current, &candidate))
        .await
        .ok()?
        .ok()?;
    same.then(|| (wallpaper.end_date.clone(), name))
}

/// 获取已下载的壁纸列表
#[tauri::command]
pub(crate) async fn get_local_wallpapers(
    enqueue_missing: Option<bool>,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<Vec<WallpaperItem>, String> {
    // 只有 Bing 的实际响应可以覆盖所选市场。本地缺图不能把任意其他市场当成重定向。
    let (wallpaper_dir, actual_read_mkt) = {
        let settings = state.settings.lock().await;
        let dir = state.wallpaper_directory.lock().await.clone();
        let actual = state.last_actual_mkt.lock().await;
        (
            dir,
            crate::utils::effective_mkt(actual.as_deref(), &settings.mkt),
        )
    };
    crate::image_migration::finish(&app, &wallpaper_dir, None).await;
    let index = storage::get_index_snapshot(&wallpaper_dir)
        .await
        .map_err(|e| {
            error!(target: "commands", "获取本地壁纸列表失败: {}", e);
            e.to_string()
        })?;
    let wallpapers = index.get_wallpapers_for_mkt(&actual_read_mkt);
    info!(target: "commands", "成功获取 {} 张本地壁纸（mkt: {}）", wallpapers.len(), actual_read_mkt);

    let mut legacy = None;
    if !wallpapers.is_empty()
        && let Ok(Some(current)) = wallpaper_manager::get_current_wallpaper_path(&app).await
    {
        legacy = current_legacy_image(
            &wallpaper_dir,
            current.clone(),
            &wallpapers,
            &actual_read_mkt,
        )
        .await;
        // 横图与竖图分别去重，系统当前的竖图不一定沿用横图的市场前缀。
        if legacy.is_none()
            && let Some(name) = current.file_name().and_then(|s| s.to_str())
            && name.ends_with("r.jpg")
            && let Some((date, _)) = name.split_once('_')
            && let Some(item) = index
                .mkt
                .get(&actual_read_mkt)
                .and_then(|group| group.get(date))
            && index.image_name(item, &actual_read_mkt, true) == name
            && current.parent() == wallpaper_dir.canonicalize().ok().as_deref()
        {
            legacy = Some((date.to_owned(), name.to_owned()));
        }
    }
    let mut missing_wallpapers = Vec::new();
    let scope = app.asset_protocol_scope();
    let mut items = Vec::with_capacity(wallpapers.len());
    for wallpaper in wallpapers {
        let file_name = index.image_name(&wallpaper, &actual_read_mkt, false);
        let path = wallpaper_dir.join(&file_name);
        // 用户选择的自定义目录在重启后不保留临时授权，只授权索引内的图片。
        if path.is_symlink() {
            return Err(format!("壁纸不能是符号链接: {}", path.display()));
        }
        if !scope.is_allowed(&path) {
            scope
                .allow_file(&path)
                .map_err(|e| format!("无法授权壁纸预览: {e}"))?;
        }
        if !path.exists() {
            warn!(target: "commands", "壁纸文件不存在，将触发重新下载: {}", path.display());
            missing_wallpapers.push(file_name.clone());
        }
        items.push(WallpaperItem {
            legacy_file_name: legacy
                .as_ref()
                .filter(|(date, _)| date == &wallpaper.end_date)
                .map(|(_, name)| name.clone()),
            wallpaper,
            file_name,
        });
    }

    // 手动修复结束时只重新读取索引。不能对已失败的图片立刻发起另一轮重试。
    if enqueue_missing.unwrap_or(true) && !missing_wallpapers.is_empty() {
        warn!(
            target: "commands",
            "发现 {} 个缺失的壁纸文件，将触发重新下载",
            missing_wallpapers.len()
        );
        let wallpaper_dir_clone = wallpaper_dir.clone();
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            update_cycle::redownload_missing_wallpapers(
                missing_wallpapers,
                wallpaper_dir_clone,
                actual_read_mkt,
                app_clone,
            )
            .await;
        });
    }

    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn legacy_image_must_match_directory_orientation_and_contents() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let folder = std::env::temp_dir().join(format!("legacy-current-{unique}"));
        std::fs::create_dir(&folder).unwrap();
        let folder = folder.canonicalize().unwrap();
        let items = [LocalWallpaper {
            end_date: "20260326".into(),
            title: String::new(),
            copyright: String::new(),
            copyright_link: String::new(),
            urlbase: "/th?id=OHR.Test".into(),
        }];
        let old = folder.join("20260326r.jpg");
        let portrait = storage::get_wallpaper_path(&folder, &items[0], "zh-CN", true);
        let landscape = storage::get_wallpaper_path(&folder, &items[0], "zh-CN", false);
        std::fs::write(&old, b"image").unwrap();
        std::fs::write(&landscape, b"image").unwrap();
        std::fs::write(&portrait, b"other").unwrap();
        let lookup = |path| current_legacy_image(&folder, path, &items, "zh-CN");
        assert_eq!(lookup(old.clone()).await, None);
        std::fs::copy(&old, &portrait).unwrap();
        assert_eq!(
            lookup(old.clone()).await,
            Some(("20260326".into(), "20260326r.jpg".into()))
        );
        assert_eq!(lookup(portrait).await, None);
        let sub = folder.join("another");
        std::fs::create_dir(&sub).unwrap();
        let other = sub.join("20260326r.jpg");
        std::fs::copy(old, &other).unwrap();
        assert_eq!(lookup(other).await, None);
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn only_regular_files_inside_the_wallpaper_directory_are_accepted() {
        let directory = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("icons")
            .canonicalize()
            .unwrap();
        let icon = directory.join("tray-icon-macos@2x.png");
        assert_eq!(checked_image_path(&directory, &icon).unwrap(), icon);
        assert!(checked_image_path(&directory, &directory).is_err());
        assert!(checked_image_path(&directory, &directory.join("missing.jpg")).is_err());
        assert!(checked_image_path(&directory, &directory.join("../Cargo.toml")).is_err());
    }
}
