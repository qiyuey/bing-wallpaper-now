//! 按磁盘上的索引修复当前图库。只处理可验证的目标，不根据相似的文件名猜测来源。
use crate::{
    AppState, bing_api, download_manager, image_migration,
    models::WallpaperIndex,
    repair_scan::{self, RepairImage},
    storage,
};
use anyhow::{Context, Result, ensure};
use serde::Serialize;
use std::path::Path;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Default, Debug, Serialize)]
pub(crate) struct RepairResult {
    images_recovered: usize,
    duplicates_removed: usize,
    unresolved: usize,
    images_failed: usize,
}

#[derive(Clone, Copy, Serialize)]
struct Progress {
    completed: usize,
    total: usize,
}

// 不能沿用已经加载到内存的旧索引。旧版本仍走正常的事务迁移。
async fn reload(directory: &Path) -> Result<(), String> {
    let manager = storage::get_index_manager(directory);
    let mut cache = manager.cache.lock().await;
    *cache = None;
    let index = manager.load_from_disk().await.map_err(|error| {
        log::warn!(target: "repair", "读取图库索引失败: {error:#}");
        let msg = error.to_string();
        if msg.starts_with("Unsupported index version:") {
            "UNSUPPORTED_INDEX"
        } else if error.downcast_ref::<serde_json::Error>().is_some()
            || msg.starts_with("Invalid wallpaper index entry:")
        {
            "CORRUPT_INDEX"
        } else {
            "REPAIR_FAILED"
        }
    })?;
    *cache = Some(index);
    Ok(())
}

fn matches_index(image: &RepairImage, index: &WallpaperIndex) -> bool {
    let Some(item) = index
        .mkt
        .get(&image.market)
        .and_then(|m| m.get(&image.item.end_date))
    else {
        return false;
    };
    let current_name = index.image_name(item, &image.market, image.portrait);
    item.urlbase == image.item.urlbase
        && storage::validate_wallpaper_mkt(item, &image.market)
        && image.path.file_name().and_then(|f| f.to_str()) == Some(&current_name)
}

// 缺图仅独占创建。空文件和已确认截断的下载可以补齐，内容不同的原文件不能被覆盖。
fn commit_image(temp: tempfile::TempPath, target: &Path, invalid: bool) -> Result<()> {
    if !invalid || !target.try_exists()? {
        temp.persist_noclobber(target)?;
        return Ok(());
    }
    ensure!(repair_scan::confirmed_invalid(target), "原文件已改变");
    use std::io::{BufReader, Read};
    let mut source = BufReader::new(std::fs::File::open(target)?);
    let original = source.get_ref().metadata()?;
    ensure!(
        original.len() < temp.metadata()?.len(),
        "下载内容不能补全原文件"
    );
    if original.len() > 0 {
        let mut replacement = BufReader::new(std::fs::File::open(&temp)?);
        let mut left = [0; 16384];
        let mut right = [0; 16384];
        loop {
            let len = source.read(&mut left)?;
            if len == 0 {
                break;
            }
            replacement.read_exact(&mut right[..len])?;
            ensure!(left[..len] == right[..len], "原文件与下载内容不符");
        }
    }
    // Windows 的文件替换要求先关闭读取句柄。关闭后再次核对文件，不能按旧状态提交。
    drop(source);
    let current = target.symlink_metadata()?;
    ensure!(
        current.is_file()
            && original.len() == current.len()
            && original.modified()? == current.modified()?
            && original.created()? == current.created()?,
        "文件在修复期间发生变化"
    );
    temp.persist(target)?;
    Ok(())
}

async fn recover(directory: &Path, image: &RepairImage, invalid: bool) -> Result<bool> {
    ensure!(
        image.item.urlbase.starts_with("/th?id=OHR.")
            && storage::validate_wallpaper_mkt(&image.item, &image.market),
        "没有可验证的图源"
    );
    let lock = download_manager::download_lock(&image.path);
    let _guard = lock.lock().await;
    if !invalid && image.path.try_exists()? {
        ensure!(storage::valid_replacement(&image.path)?, "已有文件无法确认");
        return Ok(false);
    }
    let resolution = if image.portrait { "1080x1920" } else { "UHD" };
    let url = bing_api::get_wallpaper_url(&image.item.urlbase, resolution);
    let temp = download_manager::fetch_validated(&url, &image.path).await?;
    // 网络请求可能耗时较长。提交前重新检查磁盘上的市场、图源、方向和共享引用。
    let manager = storage::get_index_manager(directory);
    let _cache = manager.cache.lock().await;
    let latest = manager
        .committed_index()
        .await?
        .context("找不到已提交的索引")?;
    ensure!(matches_index(image, &latest), "索引目标已改变");
    let target = image.path.clone();
    tokio::task::spawn_blocking(move || commit_image(temp, &target, invalid)).await??;
    Ok(true)
}

async fn run(app: &AppHandle, directory: &Path) -> Result<RepairResult, String> {
    let mut result = RepairResult::default();
    let dir = directory.to_owned();
    reload(directory).await?;
    let (_, removed) = image_migration::reconcile(app, directory, None)
        .await
        .map_err(|e| e.to_string())?;
    result.duplicates_removed += removed;
    let snapshot = storage::get_index_snapshot(directory)
        .await
        .map_err(|e| e.to_string())?;
    let scan = tokio::task::spawn_blocking(move || repair_scan::scan(&dir, &snapshot))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    let total = scan.missing.len();
    let mut progress = Progress {
        completed: 0,
        total,
    };
    if total > 0 {
        let _ = app.emit("wallpaper-repair-progress", progress);
    }
    for image in scan.missing {
        let invalid = scan.invalid.binary_search(&image.path).is_ok();
        match recover(directory, &image, invalid).await {
            Ok(written) => {
                result.images_recovered += usize::from(written);
                let day = &image.item.end_date;
                let (_, removed) = image_migration::reconcile(app, directory, Some(day))
                    .await
                    .map_err(|e| e.to_string())?;
                result.duplicates_removed += removed;
                if written && !image.portrait && image.path.is_file() {
                    let _ = app.emit(
                        "image-downloaded",
                        image.path.file_name().unwrap_or_default().to_string_lossy(),
                    );
                }
            }
            Err(err) => {
                log::warn!(target: "repair", "未恢复 {}: {err:#}",image.path.display());
                result.images_failed += 1;
                // 避免断网时对整个历史图库逐个等待超时。
                if err
                    .downcast_ref::<reqwest::Error>()
                    .is_some_and(|e| e.is_connect() || e.is_timeout())
                {
                    result.unresolved += total - progress.completed - 1;
                    progress.completed = total;
                    let _ = app.emit("wallpaper-repair-progress", progress);
                    break;
                }
            }
        }
        progress.completed += 1;
        let _ = app.emit("wallpaper-repair-progress", progress);
    }
    result.unresolved += scan.skipped
        + scan
            .legacy
            .iter()
            .filter(|path| path.try_exists().unwrap_or(true))
            .count();
    Ok(result)
}

/// 检查和修复当前图库，避免与目录切换、导入导出及新索引同步并发。
#[tauri::command]
pub(crate) async fn repair_wallpapers(app: AppHandle) -> Result<RepairResult, String> {
    let state = app.state::<AppState>();
    let library = state
        .library_lock
        .try_lock()
        .map_err(|_| "REPAIR_IN_PROGRESS")?;
    let update = state.update_lock.lock().await;
    let directory = state.wallpaper_directory.lock().await.clone();
    let result = if directory.is_dir() {
        let canonical = directory.canonicalize().map_err(|_| "DIRECTORY_CHANGED")?;
        run(&app, &canonical).await
    } else if !directory.try_exists().map_err(|e| e.to_string())? {
        Ok(RepairResult::default())
    } else {
        Err("DIRECTORY_CHANGED".into())
    };
    drop(update);
    drop(library);
    log::info!(target: "repair", "图库修复结果: {result:?}");
    if result.is_ok() {
        let _ = app.emit("wallpaper-updated", serde_json::json!({"reloadOnly": true}));
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_http::jpeg;
    use std::fs;

    fn staged(dir: &Path, bytes: &[u8]) -> tempfile::TempPath {
        let path = tempfile::NamedTempFile::new_in(dir)
            .unwrap()
            .into_temp_path();
        fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn repair_restores_missing_empty_and_truncated_files_without_leftovers() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("landscape.jpg");
        let full = jpeg(70);
        commit_image(staged(dir.path(), &full), &target, false).unwrap();
        assert_eq!(fs::read(&target).unwrap(), full);
        for prefix in [0, 64] {
            fs::write(&target, &full[..prefix]).unwrap();
            assert!(repair_scan::confirmed_invalid(&target));
            commit_image(staged(dir.path(), &full), &target, true).unwrap();
            assert_eq!(fs::read(&target).unwrap(), full);
        }
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn repair_preserves_a_replaced_file_or_unrelated_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("existing.jpg");
        for data in [jpeg(99), b"unrecognized data".to_vec()] {
            fs::write(&target, &data).unwrap();
            for invalid in [true, false] {
                assert!(commit_image(staged(dir.path(), &jpeg(200)), &target, invalid).is_err());
                assert_eq!(fs::read(&target).unwrap(), data);
            }
        }
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn unreadable_or_future_index_is_never_rebuilt_from_names() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("index.json");
        let photo = dir.path().join("20251026.jpg");
        fs::write(&photo, jpeg(18)).unwrap();
        for (data, expected) in [
            ("{truncated", "CORRUPT_INDEX"),
            (r#"{"version":6,"mkt":{}}"#, "CORRUPT_INDEX"),
            (r#"{"version":7}"#, "UNSUPPORTED_INDEX"),
        ] {
            fs::write(&path, data).unwrap();
            assert_eq!(reload(dir.path()).await.unwrap_err(), expected);
            assert_eq!(fs::read_to_string(&path).unwrap(), data);
            assert_eq!(fs::read(&photo).unwrap(), jpeg(18));
        }
    }

    #[tokio::test]
    async fn target_is_revalidated_when_index_or_source_changes() {
        let dir = tempfile::tempdir().unwrap();
        let mut index = WallpaperIndex::new();
        let wallpaper = crate::models::LocalWallpaper {
            title: "Lake".into(),
            copyright: String::new(),
            copyright_link: String::new(),
            end_date: "20251026".into(),
            urlbase: "/th?id=OHR.Lake_ZH-CN123".into(),
        };
        index.upsert_wallpapers_for_mkt("zh-CN", vec![wallpaper]);
        let task = repair_scan::scan(dir.path(), &index)
            .unwrap()
            .missing
            .pop()
            .unwrap();
        assert!(matches_index(&task, &index));
        let entry = index.mkt["zh-CN"].get_mut("20251026").unwrap();
        entry.urlbase = "/th?id=OHR.Other_ZH-CN123".into();
        assert!(!matches_index(&task, &index));
        assert!(!matches_index(&task, &WallpaperIndex::new()));
    }

    #[tokio::test]
    async fn offline_error_remains_detectable_before_attempting_an_entire_library() {
        let dir = tempfile::tempdir().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/image.jpg", listener.local_addr().unwrap());
        drop(listener);
        let error = download_manager::fetch_validated(&url, &dir.path().join("photo.jpg"))
            .await
            .unwrap_err();
        assert!(
            error
                .downcast_ref::<reqwest::Error>()
                .is_some_and(|err| err.is_connect())
        );
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }
}
