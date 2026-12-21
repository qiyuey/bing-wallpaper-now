//! Reconcile older names only after publishing a durable reference to the retained image.
use crate::{
    AppState,
    index_manager::IndexManager,
    models::{LocalWallpaper, WallpaperIndex},
    storage, wallpaper_manager,
};
use anyhow::Result;
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Emitter, Manager};

type Replacements = Vec<(PathBuf, PathBuf)>;

impl WallpaperIndex {
    /// An imported index can only redirect to a generated filename for the same day and orientation.
    pub(crate) fn image_name(&self, item: &LocalWallpaper, market: &str, portrait: bool) -> String {
        let name = storage::wallpaper_file_name(item, market, portrait);
        if let Some(target) = self.shared_images.get(&name)
            && valid_target(target, &item.end_date, portrait)
        {
            return target.clone();
        }
        name
    }
}

fn valid_target(name: &str, date: &str, portrait: bool) -> bool {
    let suffix = if portrait { "r.jpg" } else { ".jpg" };
    let Some((day, rest)) = name.strip_suffix(suffix).and_then(|s| s.split_once('_')) else {
        return false;
    };
    let Some((market, id)) = rest.split_once('_') else {
        return false;
    };
    day == date
        && storage::valid_cache_key(day, market)
        && id.len() == 16
        && id.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Only compare candidates from overlapping markets. No similarity or title-based guesses.
fn find_shared_files(
    index: &WallpaperIndex,
    directory: &Path,
    only: Option<&str>,
) -> Result<(BTreeMap<String, String>, Replacements)> {
    let mut groups: HashMap<&str, Vec<(&str, &LocalWallpaper)>> = HashMap::new();
    for (market, items) in &index.mkt {
        for (date, item) in items {
            if only.is_none_or(|day| day == date) {
                groups.entry(date).or_default().push((market, item));
            }
        }
    }
    let mut aliases = index.shared_images.clone();
    let mut remove = vec![];
    for entries in groups.values().filter(|items| items.len() > 1) {
        for portrait in [false, true] {
            let mut retained: Vec<String> = vec![];
            // Keep an existing shared target first, so adding a market never creates a chain.
            let mut names: Vec<_> = entries
                .iter()
                .map(|(mkt, item)| {
                    let name = storage::wallpaper_file_name(item, mkt, portrait);
                    let resolved = index.image_name(item, mkt, portrait);
                    (name, resolved)
                })
                .collect();
            names.sort_by(|(a, x), (b, y)| (a == x).cmp(&(b == y)).then_with(|| y.cmp(x)));
            for (name, resolved) in names {
                let path = directory.join(&name);
                if name != resolved {
                    let target = directory.join(&resolved);
                    let own_file = path.is_file();
                    if target.is_file()
                        && !target.is_symlink()
                        && (!own_file || storage::identical_images(&path, &target)?)
                        && storage::valid_replacement(&target).unwrap_or(false)
                    {
                        if !retained.contains(&resolved) {
                            retained.push(resolved.clone());
                        }
                        // A crash between the index commit and unlink leaves both names.
                        if own_file {
                            remove.push((path, target));
                        }
                        continue;
                    }
                    // Missing shared file or a newly distinct image: recover via the original market.
                    aliases.remove(&name);
                }
                if !path.is_file() || path.is_symlink() || retained.contains(&name) {
                    continue;
                }
                let mut duplicate = false;
                for keep in &retained {
                    let other = directory.join(keep);
                    if storage::identical_images(&path, &other)?
                        && storage::valid_replacement(&other).unwrap_or(false)
                    {
                        aliases.insert(name.clone(), keep.clone());
                        remove.push((path.clone(), other));
                        duplicate = true;
                        break;
                    }
                }
                if !duplicate {
                    retained.push(name);
                }
            }
        }
    }
    Ok((aliases, remove))
}

impl IndexManager {
    /// Commit aliases before any removal. Re-read the index under the writer lock before changing it.
    async fn register_shared_images(&self, date: Option<&str>) -> Result<Replacements> {
        let snapshot = self.load_index().await?;
        if snapshot.mkt.len() < 2 {
            return Ok(vec![]);
        }
        let dir = self.directory.canonicalize()?;
        let only = date.map(str::to_owned);
        let (before, after, files) = tokio::task::spawn_blocking(move || {
            let (aliases, files) = find_shared_files(&snapshot, &dir, only.as_deref())?;
            Ok::<_, anyhow::Error>((snapshot.shared_images, aliases, files))
        })
        .await??;
        if before != after {
            let mut cache = self.cache.lock().await;
            let Some(mut latest) = self.committed_index().await? else {
                return Ok(vec![]);
            };
            if latest.shared_images != before || latest.mkt.is_empty() {
                return Ok(vec![]);
            }
            latest.shared_images = after;
            self.save_index(&latest).await?;
            *cache = Some(latest);
        }
        Ok(files)
    }
}

/// Import references only if the destination received the exact shared file.
/// Never redirect a pre-existing market image to different content.
pub(crate) async fn transfer_references(
    source: &WallpaperIndex,
    from: &Path,
    to: &Path,
) -> Result<()> {
    if source.shared_images.is_empty() {
        return Ok(());
    }
    let manager = storage::get_index_manager(to);
    let mut cache = manager.cache.lock().await;
    let Some(mut target) = manager.committed_index().await? else {
        return Ok(());
    };
    let mut pairs = Vec::new();
    for (market, entries) in &source.mkt {
        for item in entries.values() {
            if !storage::validate_wallpaper_mkt(item, market) {
                continue;
            }
            for portrait in [false, true] {
                let name = storage::wallpaper_file_name(item, market, portrait);
                let shared = source.image_name(item, market, portrait);
                if shared != name && !target.shared_images.contains_key(&name) {
                    pairs.push((name, shared));
                }
            }
        }
    }
    let from = from.to_path_buf();
    let to = to.to_path_buf();
    let verified = tokio::task::spawn_blocking(move || {
        pairs.retain(|(name, shared)| {
            to.join(name)
                .symlink_metadata()
                .is_err_and(|err| err.kind() == std::io::ErrorKind::NotFound)
                && storage::identical_images(&from.join(shared), &to.join(shared)).unwrap_or(false)
        });
        pairs
    })
    .await?;
    if !verified.is_empty() {
        target.shared_images.extend(verified);
        manager.save_index(&target).await?;
        *cache = Some(target);
    }
    Ok(())
}

/// Resolve the cached file for commands that only hold a wallpaper rather than the index.
pub(crate) async fn image_path(
    directory: &Path,
    item: &LocalWallpaper,
    market: &str,
    portrait: bool,
) -> Result<PathBuf, String> {
    let index = storage::get_index_snapshot(directory)
        .await
        .map_err(|e| e.to_string())?;
    Ok(directory.join(index.image_name(item, market, portrait)))
}

/// Refresh card URLs only when the downloaded image became a shared reference.
pub(crate) async fn after_download(app: &AppHandle, directory: &Path, date: Option<&str>) {
    if finish(app, directory, date).await {
        let _ = app.emit("wallpaper-updated", ());
    }
}

/// Coordinate file cleanup with manual and automatic desktop changes.
pub(crate) async fn finish(app: &AppHandle, directory: &Path, date: Option<&str>) -> bool {
    match reconcile(app, directory, date).await {
        Ok((changed, _)) => changed,
        Err(e) => {
            log::warn!(target:"migration","未能完成旧图片整理，保留待处理文件: {e:#}");
            false
        }
    }
}

/// 返回是否需要刷新共享路径以及实际清理的文件数，供手动修复汇总。
pub(crate) async fn reconcile(
    app: &AppHandle,
    directory: &Path,
    date: Option<&str>,
) -> Result<(bool, usize)> {
    if !directory.is_dir() {
        return Ok((false, 0));
    }
    let state = app.state::<AppState>();
    let directory = directory.canonicalize()?;
    let directory = directory.as_path();
    let manager = storage::get_index_manager(directory);
    let mut replacements = manager.register_shared_images(date).await?;
    let shared = !replacements.is_empty();
    replacements.extend(storage::legacy_image_replacements(directory, date).await?);
    if replacements.is_empty() {
        return Ok((false, 0));
    }
    let _apply = state.wallpaper_apply_lock.lock().await;
    if state.wallpaper_directory.lock().await.canonicalize()? != directory {
        return Ok((false, 0));
    }
    let protected =
        match wallpaper_manager::migrate_wallpaper_paths(app, directory, &replacements).await {
            Ok(paths) => paths,
            Err(error) => {
                // 桌面路径无法核实时仅延后清理，不能阻止其他图片被修复。
                log::warn!(target: "migration", "未确认桌面路径，保留原图: {error:#}");
                return Ok((false, 0));
            }
        };
    let removed = storage::cleanup_legacy_images(&replacements, &protected).await?;
    if removed > 0 {
        log::info!(target:"migration","整理完成，已移除 {removed} 个重复的图片路径");
        let mut current = state.current_wallpaper_path.lock().await;
        if let Some((_, new)) = replacements
            .iter()
            .find(|(old, _)| current.as_ref() == Some(old) && !old.exists())
        {
            *current = Some(new.clone());
            let _ = app.emit("current-wallpaper-changed", new.to_string_lossy());
        }
    }
    Ok((shared && removed > 0, removed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_http::jpeg;
    use std::fs;

    fn make_item(market: &str) -> LocalWallpaper {
        LocalWallpaper {
            title: market.into(),
            copyright: String::new(),
            copyright_link: String::new(),
            end_date: "20261221".into(),
            urlbase: format!("/th?id=OHR.Snow_{}1234567890", market.to_uppercase()),
        }
    }

    #[test]
    fn shared_names_cannot_escape_the_directory_or_switch_day_or_orientation() {
        let item = make_item("en-US");
        let own = storage::wallpaper_file_name(&item, "en-US", false);
        let mut index = WallpaperIndex::new();
        for bad in [
            "../20261221_zh-CN_0123456789abcdef.jpg",
            "20261221_../file_0123456789abcdef.jpg",
            "20261220_zh-CN_0123456789abcdef.jpg",
            "20261221_zh-CN_0123456789abcdefr.jpg",
            "20261221.jpg",
        ] {
            index.shared_images.insert(own.clone(), bad.into());
            assert_eq!(index.image_name(&item, "en-US", false), own);
        }
    }

    #[tokio::test]
    async fn migration_keeps_one_file_per_distinct_image_and_survives_restart_and_transfer() {
        let dir = std::env::temp_dir().join(format!(
            "bwn-shared-{}-{}",
            std::process::id(),
            std::time::UNIX_EPOCH.elapsed().unwrap().as_nanos()
        ));
        let export = dir.join("export");
        fs::create_dir_all(&export).unwrap();
        let original = jpeg(120);
        let other = jpeg(80);
        let mut index = WallpaperIndex::new();
        for market in ["en-US", "zh-CN", "ja-JP"] {
            let item = make_item(market);
            fs::write(
                dir.join(index.image_name(&item, market, false)),
                if market == "ja-JP" { &other } else { &original },
            )
            .unwrap();
            index.upsert_wallpapers_for_mkt(market, vec![item]);
        }
        let old = dir.join("20261221.jpg");
        fs::write(&old, &original).unwrap();
        let manager = IndexManager::new(dir.clone());
        manager.save_index(&index).await.unwrap();
        let first = manager.register_shared_images(None).await.unwrap();
        assert_eq!(first.len(), 1);
        // Simulate a restart after committing the shared name, before removing the duplicate.
        let reopened = IndexManager::new(dir.clone());
        let mut candidates = reopened.register_shared_images(None).await.unwrap();
        assert_eq!(candidates, first);
        candidates.extend(
            storage::legacy_image_replacements(&dir, None)
                .await
                .unwrap(),
        );
        assert_eq!(
            storage::cleanup_legacy_images(&candidates, &[])
                .await
                .unwrap(),
            2
        );
        assert!(!old.exists());
        let saved = reopened.load_index().await.unwrap();
        assert_eq!(saved.mkt.len(), 3);
        assert_eq!(saved.shared_images.len(), 1);
        assert!(
            reopened
                .register_shared_images(None)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            fs::read_dir(&dir)
                .unwrap()
                .flatten()
                .filter(|e| e.path().extension().is_some_and(|ext| ext == "jpg"))
                .count(),
            2
        );
        let target = IndexManager::new(export.clone());
        target.save_index(&index).await.unwrap();
        let stats = storage::copy_wallpaper_images(&saved, &dir, &export)
            .await
            .unwrap();
        assert_eq!(stats.copied, 2);
        transfer_references(&saved, &dir, &export).await.unwrap();
        let exported = target.load_index().await.unwrap();
        assert_eq!(saved.shared_images, exported.shared_images);
        for market in ["zh-CN", "en-US", "ja-JP"] {
            let item = make_item(market);
            let name = saved.image_name(&item, market, false);
            for folder in [&dir, &export] {
                let path = folder.join(&name);
                let (found, portrait) = storage::wallpaper_for_file(folder, &path, market)
                    .await
                    .unwrap();
                assert_eq!(found.title, market);
                assert!(!portrait);
                assert_eq!(
                    fs::read(path).unwrap(),
                    if market == "ja-JP" { &other } else { &original }.as_slice()
                );
            }
        }
        // A replacement URL must not inherit a previously shared file.
        let mut updated = make_item("en-US");
        updated.urlbase.push_str("updated");
        assert_eq!(
            saved.image_name(&updated, "en-US", false),
            storage::wallpaper_file_name(&updated, "en-US", false)
        );
        fs::remove_dir_all(dir).unwrap();
    }
}
