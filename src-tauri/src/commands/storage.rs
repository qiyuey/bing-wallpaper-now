use crate::{AppState, models::WallpaperIndex, storage};
use chrono::Local;
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub(crate) struct WallpaperDataStats {
    count: usize,
    earliest_end_date: Option<String>,
    latest_end_date: Option<String>,
}

fn build_wallpaper_data_stats(index: &WallpaperIndex) -> WallpaperDataStats {
    // 同一天可有多张不同的市场壁纸；共用图片和对应的竖屏版本只计一次。
    let mut images = std::collections::BTreeSet::new();
    for (market, entries) in &index.mkt {
        for (date, item) in entries {
            images.insert((date, index.image_name(item, market, false)));
        }
    }
    WallpaperDataStats {
        count: images.len(),
        earliest_end_date: images.first().map(|(date, _)| (*date).clone()),
        latest_end_date: images.last().map(|(date, _)| (*date).clone()),
    }
}

/// 获取默认壁纸目录
#[tauri::command]
pub(crate) async fn get_default_wallpaper_directory() -> Result<String, String> {
    storage::get_default_wallpaper_directory()
        .map_err(|e| e.to_string())
        .map(|p| p.to_string_lossy().to_string())
}

/// 获取最后一次成功更新时间（本地时区）
/// 优先从内存状态读取，如果为空则从索引文件读取
#[tauri::command]
pub(crate) async fn get_last_update_time(
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    {
        let guard = state.last_update_time.lock().await;
        if let Some(dt) = *guard {
            return Ok(Some(dt.format("%Y-%m-%d %H:%M:%S").to_string()));
        }
    }

    let wallpaper_dir = {
        let dir = state.wallpaper_directory.lock().await;
        dir.clone()
    };

    match storage::get_index_snapshot(&wallpaper_dir).await {
        Ok(index) if index.mkt.is_empty() => Ok(None),
        Ok(index) if index.mkt.values().any(|entries| !entries.is_empty()) => {
            let local_time = index.last_updated.with_timezone(&Local);
            Ok(Some(local_time.format("%Y-%m-%d %H:%M:%S").to_string()))
        }
        Ok(_) | Err(_) => Ok(None),
    }
}

#[tauri::command]
pub(crate) async fn get_update_in_progress(
    state: tauri::State<'_, AppState>,
) -> Result<bool, String> {
    Ok(state.update_lock.try_lock().is_err())
}

/// 只打开后端当前配置的壁纸目录，支持系统图片目录之外的用户选择。
#[tauri::command]
pub(crate) async fn open_wallpaper_directory(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    let dir = state.wallpaper_directory.lock().await.clone();
    if !dir.is_absolute() {
        return Err("壁纸目录必须是绝对路径".into());
    }
    storage::ensure_wallpaper_directory(&dir)
        .await
        .map_err(|e| e.to_string())?;
    if !dir.is_dir() {
        return Err("壁纸路径不是目录".into());
    }
    app.opener()
        .open_path(dir.to_string_lossy(), None::<&str>)
        .map_err(|e| e.to_string())
}

/// 获取当前壁纸目录（用户自定义或默认）
#[tauri::command]
pub(crate) async fn get_wallpaper_directory(
    state: tauri::State<'_, AppState>,
) -> Result<String, String> {
    let wallpaper_dir = state.wallpaper_directory.lock().await;
    Ok(wallpaper_dir.to_string_lossy().to_string())
}

/// 获取当前壁纸目录中的全量唯一壁纸数据统计
#[tauri::command]
pub(crate) async fn get_wallpaper_data_stats(
    state: tauri::State<'_, AppState>,
) -> Result<WallpaperDataStats, String> {
    let wallpaper_dir = {
        let dir = state.wallpaper_directory.lock().await;
        dir.clone()
    };

    let index = storage::get_index_snapshot(&wallpaper_dir)
        .await
        .map_err(|e| e.to_string())?;

    Ok(build_wallpaper_data_stats(&index))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::LocalWallpaper;

    fn make_wallpaper(end_date: &str, title: &str) -> LocalWallpaper {
        LocalWallpaper {
            title: title.to_string(),
            copyright: format!("Copyright for {}", title),
            copyright_link: "https://example.com".to_string(),
            end_date: end_date.to_string(),
            urlbase: format!("/th?id=OHR.{}", title),
        }
    }

    #[test]
    fn same_date_counts_distinct_images_but_not_shared_references() {
        let mut index = WallpaperIndex::new();
        index.upsert_wallpapers_for_mkt(
            "zh-CN",
            vec![
                make_wallpaper("20240103", "Third"),
                make_wallpaper("20240101", "First"),
            ],
        );
        index.upsert_wallpapers_for_mkt(
            "en-US",
            vec![
                make_wallpaper("20240103", "Third English"),
                make_wallpaper("20240102", "Second"),
            ],
        );

        assert_eq!(build_wallpaper_data_stats(&index).count, 4);
        let name = index.image_name(&index.mkt["en-US"]["20240103"], "en-US", false);
        let target = index.image_name(&index.mkt["zh-CN"]["20240103"], "zh-CN", false);
        index.shared_images.insert(name, target);
        let stats = build_wallpaper_data_stats(&index);

        assert_eq!(stats.count, 3);
        assert_eq!(stats.earliest_end_date.as_deref(), Some("20240101"));
        assert_eq!(stats.latest_end_date.as_deref(), Some("20240103"));
    }

    #[test]
    fn test_build_wallpaper_data_stats_empty_index() {
        let index = WallpaperIndex::new();
        let stats = build_wallpaper_data_stats(&index);

        assert_eq!(stats.count, 0);
        assert_eq!(stats.earliest_end_date, None);
        assert_eq!(stats.latest_end_date, None);
    }
}
