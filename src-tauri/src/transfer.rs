use log::info;
use serde::{Deserialize, Serialize};
use std::path::Path;
use tauri::Emitter;

use crate::{AppState, index_manager, models, storage};

/// 导入/导出结果统计
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct TransferResult {
    /// 实际新增的元数据条目数（目标索引中原本不存在的）
    metadata_new: usize,
    /// 覆盖更新的元数据条目数（目标索引中已存在相同 key 的）
    metadata_updated: usize,
    /// 因 mkt 验证失败而跳过的条目数
    metadata_skipped: usize,
    images_copied: usize,
    images_skipped: usize,
    images_failed: usize,
    mkt_count: usize,
}

/// 合并元数据。目标索引无法读取时终止操作，避免覆盖旧索引或拷贝无归属的图片。
///
/// 使用 `storage::save_wallpapers_metadata`，走全局 IndexManager 缓存，
/// 确保写入后同一目录的后续读取能看到最新数据。
async fn merge_metadata_to_directory(
    source_mkt: &indexmap::IndexMap<String, indexmap::IndexMap<String, models::LocalWallpaper>>,
    directory: &Path,
) -> Result<(usize, usize, usize), String> {
    let mut metadata_new: usize = 0;
    let mut metadata_updated: usize = 0;
    let mut metadata_skipped: usize = 0;

    for (mkt, wallpapers_map) in source_mkt {
        let wallpapers: Vec<_> = wallpapers_map.values().cloned().collect();
        let total = wallpapers.len();
        let result = storage::save_wallpapers_metadata(wallpapers, directory, mkt)
            .await
            .map_err(|e| format!("Failed to merge metadata for {mkt}: {e}"))?;
        metadata_new += result.new_count;
        metadata_updated += result.validated - result.new_count;
        metadata_skipped += total - result.validated;
    }
    Ok((metadata_new, metadata_updated, metadata_skipped))
}

/// 检查两个路径是否指向同一目录
fn is_same_directory(a: &Path, b: &Path) -> bool {
    let a_canonical = a.canonicalize().unwrap_or_else(|_| a.to_path_buf());
    let b_canonical = b.canonicalize().unwrap_or_else(|_| b.to_path_buf());
    a_canonical == b_canonical
}

/// 导入和导出走同一写入流程，先验证并合并索引，再复制图片和重建共享引用。
async fn transfer_data(
    index: &models::WallpaperIndex,
    from: &Path,
    to: &Path,
) -> Result<TransferResult, String> {
    let mkt_count = index.mkt.len();
    if mkt_count == 0 {
        return Err("NO_DATA".into());
    }
    storage::ensure_wallpaper_directory(to)
        .await
        .map_err(|e| e.to_string())?;
    let (metadata_new, metadata_updated, metadata_skipped) =
        merge_metadata_to_directory(&index.mkt, to).await?;
    let images = storage::copy_wallpaper_images(index, from, to)
        .await
        .map_err(|e| e.to_string())?;
    crate::image_migration::transfer_references(index, from, to)
        .await
        .map_err(|e| e.to_string())?;
    Ok(TransferResult {
        metadata_new,
        metadata_updated,
        metadata_skipped,
        images_copied: images.copied,
        images_skipped: images.skipped,
        images_failed: images.failed,
        mkt_count,
    })
}

/// 从外部壁纸目录导入数据（index.json + 壁纸图片）
///
/// 读取源目录的 index.json，将元数据合并到当前索引，
/// 并将源目录中的壁纸图片复制到当前壁纸目录。
#[tauri::command]
pub(crate) async fn import_wallpapers(
    source_dir: String,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<TransferResult, String> {
    let _library = state
        .library_lock
        .try_lock()
        .map_err(|_| "REPAIR_IN_PROGRESS")?;
    let wallpaper_dir = state.wallpaper_directory.lock().await.clone();
    let result = import_from(Path::new(&source_dir), &wallpaper_dir).await?;
    info!(target: "import", "导入完成: {result:?}");
    let _ = app.emit("wallpaper-updated", ());
    Ok(result)
}

async fn import_from(source: &Path, library: &Path) -> Result<TransferResult, String> {
    if !source.is_dir() {
        return Err("NOT_DIRECTORY".into());
    }
    if is_same_directory(source, library) {
        return Err("SAME_DIRECTORY".into());
    }
    let index = index_manager::IndexManager::load_external_index(source)
        .await
        .map_err(|e| format!("Failed to load external index: {e}"))?;
    transfer_data(&index, source, library).await
}

/// 将当前壁纸数据导出到指定目录（index.json + 壁纸图片）
///
/// 读取当前壁纸目录的 index.json，将元数据合并到目标目录的索引，
/// 并将壁纸图片复制到目标目录。如果目标目录已有数据，执行合并。
#[tauri::command]
pub(crate) async fn export_wallpapers(
    target_dir: String,
    state: tauri::State<'_, AppState>,
) -> Result<TransferResult, String> {
    let _library = state
        .library_lock
        .try_lock()
        .map_err(|_| "REPAIR_IN_PROGRESS")?;
    let wallpaper_dir = state.wallpaper_directory.lock().await.clone();
    let result = export_to(&wallpaper_dir, Path::new(&target_dir)).await?;
    info!(target: "export", "导出完成: {result:?}");
    Ok(result)
}

async fn export_to(library: &Path, target: &Path) -> Result<TransferResult, String> {
    if !target.is_dir() {
        return Err("NOT_DIRECTORY".into());
    }
    if is_same_directory(library, target) {
        return Err("SAME_DIRECTORY".into());
    }
    let index = storage::get_index_snapshot(library)
        .await
        .map_err(|e| format!("Failed to load current index: {e}"))?;
    let result = transfer_data(&index, library, target).await;
    storage::remove_index_manager(target);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_http::jpeg;
    use std::fs;

    fn legacy_library(version: u32) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let market_key = if version == 4 {
            "wallpapers_by_language"
        } else {
            "mkt"
        };
        let index = serde_json::json!({
            "version": version, "last_updated": "2024-05-06T00:00:00Z",
            (market_key): {
                "en-US": {"20240506": {
                    "t": "Lake", "c": "Author", "l": "https://www.bing.com/search?q=lake",
                    "d": "20240506", "u": "/th?id=OHR.Lake_EN-US1234567890"
                }}
            }
        });
        fs::write(dir.path().join("index.json"), index.to_string()).unwrap();
        fs::write(dir.path().join("20240506.jpg"), jpeg(100)).unwrap();
        fs::write(dir.path().join("20240506r.jpg"), jpeg(200)).unwrap();
        fs::write(dir.path().join("personal.jpg"), jpeg(50)).unwrap();
        dir
    }

    #[tokio::test]
    async fn legacy_import_export_and_reimport_preserve_photos_and_metadata() {
        for version in [4, 5] {
            let old = legacy_library(version);
            let original_index = fs::read(old.path().join("index.json")).unwrap();
            let library = tempfile::tempdir().unwrap();
            let export = tempfile::tempdir().unwrap();
            let restored = tempfile::tempdir().unwrap();
            let initial = import_from(old.path(), library.path()).await.unwrap();
            assert_eq!((initial.metadata_new, initial.images_copied), (1, 2));
            assert_eq!(
                fs::read(old.path().join("index.json")).unwrap(),
                original_index
            );
            let exported = export_to(library.path(), export.path()).await.unwrap();
            assert_eq!((exported.metadata_new, exported.images_copied), (1, 2));
            let imported = import_from(export.path(), restored.path()).await.unwrap();
            assert_eq!((imported.metadata_new, imported.images_copied), (1, 2));
            let repeated = import_from(export.path(), restored.path()).await.unwrap();
            assert_eq!(
                (
                    repeated.metadata_new,
                    repeated.images_copied,
                    repeated.images_skipped
                ),
                (0, 0, 2)
            );

            let expected: serde_json::Value = serde_json::from_slice(&original_index).unwrap();
            let market = if version == 4 {
                "wallpapers_by_language"
            } else {
                "mkt"
            };
            for folder in [library.path(), export.path(), restored.path()] {
                let index = storage::get_index_snapshot(folder).await.unwrap();
                assert_eq!(index.version, 6);
                assert_eq!(serde_json::to_value(&index.mkt).unwrap(), expected[market]);
                assert_eq!(fs::read_dir(folder).unwrap().count(), 3);
                let item = &index.mkt["en-US"]["20240506"];
                for (portrait, original) in [(false, "20240506.jpg"), (true, "20240506r.jpg")] {
                    let path = folder.join(index.image_name(item, "en-US", portrait));
                    assert_eq!(
                        fs::read(path).unwrap(),
                        fs::read(old.path().join(original)).unwrap()
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn broken_destination_blocks_copy_and_preserves_existing_files() {
        let source = legacy_library(5);
        let target = tempfile::tempdir().unwrap();
        let index = target.path().join("index.json");
        fs::write(&index, b"{broken").unwrap();
        assert!(import_from(source.path(), target.path()).await.is_err());
        assert_eq!(fs::read(index).unwrap(), b"{broken");
        assert_eq!(fs::read_dir(target.path()).unwrap().count(), 1);
        assert_eq!(
            import_from(source.path(), &source.path().join("."))
                .await
                .unwrap_err(),
            "SAME_DIRECTORY"
        );
        assert_eq!(
            export_to(source.path(), source.path()).await.unwrap_err(),
            "SAME_DIRECTORY"
        );
    }
}
