use crate::index_manager::IndexManager;
use crate::models::{LocalWallpaper, WallpaperIndex};
use anyhow::{Context, Result};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::fs;

use std::collections::HashMap;
#[cfg(not(test))]
use std::sync::{Mutex, OnceLock};

/// 全局索引管理器映射表（支持多目录）
/// Key: 规范化路径，保留操作系统原始路径编码。
/// Value: 对应目录的 IndexManager
#[cfg(not(test))]
static INDEX_MANAGERS: OnceLock<Mutex<HashMap<PathBuf, Arc<IndexManager>>>> = OnceLock::new();

/// 获取索引管理器
///
/// 在生产环境中使用全局映射表管理多个目录的 IndexManager；
/// 在测试环境中为每个目录创建新实例
pub(crate) fn get_index_manager(directory: &Path) -> Arc<IndexManager> {
    #[cfg(test)]
    {
        // 测试环境：为每个目录创建独立的 IndexManager 实例
        Arc::new(IndexManager::new(directory.to_path_buf()))
    }

    #[cfg(not(test))]
    {
        // 生产环境：使用全局映射表，支持多目录
        let managers = INDEX_MANAGERS.get_or_init(|| Mutex::new(HashMap::new()));
        let mut map = managers.lock().unwrap();

        // 目录和缓存 key 使用同一规范化路径，避免链接改向后读取另一个目录的索引。
        let key = directory
            .canonicalize()
            .unwrap_or_else(|_| directory.to_path_buf());

        map.entry(key)
            .or_insert_with_key(|dir| Arc::new(IndexManager::new(dir.clone())))
            .clone()
    }
}

/// 移除指定目录的 IndexManager 缓存
///
/// 用于导入/导出完成后清理临时目录的缓存条目，防止全局映射表无限增长。
/// 测试环境下为空操作（测试不使用全局缓存）。
pub fn remove_index_manager(directory: &Path) {
    #[cfg(test)]
    {
        let _ = directory;
    }

    #[cfg(not(test))]
    {
        let managers = INDEX_MANAGERS.get_or_init(|| Mutex::new(HashMap::new()));
        let mut map = managers.lock().unwrap();
        let key = directory
            .canonicalize()
            .unwrap_or_else(|_| directory.to_path_buf());
        map.remove(&key);
    }
}

/// 获取默认的壁纸存储目录
pub fn get_default_wallpaper_directory() -> Result<PathBuf> {
    // Primary attempt: use OS-specific pictures directory
    if let Some(pictures) = dirs::picture_dir() {
        return Ok(pictures.join("Bing Wallpaper Now"));
    }

    // Fallback: construct ~/Pictures (cross-platform) then append app folder
    if let Some(home) = dirs::home_dir() {
        let pictures = home.join("Pictures");
        return Ok(pictures.join("Bing Wallpaper Now"));
    }

    // Both strategies failed
    anyhow::bail!(
        "Failed to resolve pictures directory (dirs::picture_dir() and home_dir() both returned None)"
    );
}

/// 确保壁纸目录存在
pub async fn ensure_wallpaper_directory(path: &Path) -> Result<()> {
    if !path.exists() {
        fs::create_dir_all(path)
            .await
            .context("Failed to create wallpaper directory")?;
    }
    Ok(())
}

/// 日期和市场代码将直接作为文件名的一部分，也允许 Bing 返回未列出的市场。
pub(crate) fn valid_cache_key(end_date: &str, mkt: &str) -> bool {
    end_date.len() == 8
        && end_date.bytes().all(|b| b.is_ascii_digit())
        && !mkt.is_empty()
        && mkt.len() <= 32
        && mkt.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// 缓存按市场、日期、图源和方向隔离。固定 FNV-1a 64 位算法，跨平台/版本保持文件名稳定。
pub(crate) fn wallpaper_file_name(wallpaper: &LocalWallpaper, mkt: &str, portrait: bool) -> String {
    let id = wallpaper
        .urlbase
        .bytes()
        .fold(0xcbf29ce484222325u64, |hash, b| {
            (hash ^ u64::from(b)).wrapping_mul(0x100000001b3)
        });
    let suffix = if portrait { "r" } else { "" };
    format!("{}_{mkt}_{id:016x}{suffix}.jpg", wallpaper.end_date)
}

/// 测试固定未合并的文件名。
#[cfg(test)]
pub(crate) fn get_wallpaper_path(
    directory: &Path,
    wallpaper: &LocalWallpaper,
    mkt: &str,
    portrait: bool,
) -> PathBuf {
    directory.join(wallpaper_file_name(wallpaper, mkt, portrait))
}

/// 仅接受当前目录和市场的索引条目，防止切换市场后用旧的文件名下载新市场的图片。
pub(crate) async fn wallpaper_for_file(
    directory: &Path,
    file_path: &Path,
    mkt: &str,
) -> Result<(LocalWallpaper, bool)> {
    let parent = file_path.parent().context("无法确定文件的父目录")?;
    anyhow::ensure!(
        parent.canonicalize()? == directory.canonicalize()?,
        "文件不在壁纸目录下"
    );
    let name = file_path
        .file_name()
        .and_then(|n| n.to_str())
        .context("无效的文件名")?;
    let (date, _) = name.split_once('_').context("无效的壁纸文件名")?;
    let portrait = name.ends_with("r.jpg");
    let index = get_index_snapshot(directory).await?;
    let wallpaper = index
        .mkt
        .get(mkt)
        .and_then(|items| items.get(date))
        .filter(|wallpaper| index.image_name(wallpaper, mkt, portrait) == name)
        .context("当前市场未找到匹配的壁纸")?;
    Ok((wallpaper.clone(), portrait))
}

/// 同目录迁移通常创建硬链接。复制迁移的文件按块比较，避免同时读入两张原图。
pub(crate) fn identical_images(old: &Path, new: &Path) -> std::io::Result<bool> {
    use std::io::Read;
    let a = old.symlink_metadata()?;
    let b = new.symlink_metadata()?;
    if !a.is_file() || !b.is_file() || a.len() == 0 || a.len() != b.len() {
        return Ok(false);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if a.dev() == b.dev() && a.ino() == b.ino() {
            return Ok(true);
        }
    }
    let mut old = std::fs::File::open(old)?;
    let mut new = std::fs::File::open(new)?;
    let mut left = [0; 32 * 1024];
    let mut right = [0; 32 * 1024];
    loop {
        let count = old.read(&mut left)?;
        if count == 0 {
            return Ok(new.read(&mut right)? == 0);
        }
        new.read_exact(&mut right[..count])?;
        if left[..count] != right[..count] {
            return Ok(false);
        }
    }
}

/// 检查 JPEG 结束标识和图像尺寸，避免把空文件、占位数据或截断的下载当成可用替代。
pub(crate) fn valid_replacement(path: &Path) -> Result<bool> {
    use std::io::{BufReader, Read, Seek, SeekFrom};
    let metadata = path.symlink_metadata()?;
    if !metadata.is_file() {
        return Ok(false);
    }
    let mut file = std::fs::File::open(path)?;
    file.seek(SeekFrom::End(-2))?;
    let mut end = [0; 2];
    file.read_exact(&mut end)?;
    if end != [0xff, 0xd9] {
        return Ok(false);
    }
    file.rewind()?;
    let image = image::ImageReader::new(BufReader::new(file)).with_guessed_format()?;
    Ok(image.format() == Some(image::ImageFormat::Jpeg)
        && image.into_dimensions().is_ok_and(|(w, h)| w > 0 && h > 0))
}

/// 只匹配索引中同日同方向的图片。多个市场的候选逐一比较，绝不按市场顺序猜测归属。
fn legacy_replacement(index: &WallpaperIndex, old: &Path) -> Option<PathBuf> {
    let old_name = old.file_name()?.to_str()?;
    let stem = old_name.strip_suffix(".jpg")?;
    let plain = stem.strip_suffix('r').unwrap_or(stem);
    let portrait = plain != stem;
    let date = plain.split_once('_').map_or(plain, |(date, _)| date);
    if date.len() != 8 || !date.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let dir = old.parent()?;
    let scoped = date != plain;
    if scoped
        && index.mkt.iter().any(|(market, items)| {
            items
                .get(date)
                .is_some_and(|wallpaper| index.image_name(wallpaper, market, portrait) == old_name)
        })
    {
        // 仍是任一市场的实际存储路径，不得清除。
        return None;
    }
    index.mkt.iter().find_map(|(market, items)| {
        let wallpaper = items.get(date)?;
        if !validate_wallpaper_mkt(wallpaper, market)
            || (scoped && wallpaper_file_name(wallpaper, market, portrait) != old_name)
        {
            return None;
        }
        let name = index.image_name(wallpaper, market, portrait);
        let new = dir.join(&name);
        if new.parent() != Some(dir)
            || new.as_os_str().eq_ignore_ascii_case(old.as_os_str())
            || !name.starts_with(&format!("{date}_"))
            || name.ends_with("r.jpg") != portrait
            || !name.ends_with(".jpg")
        {
            return None;
        }
        (identical_images(old, &new).unwrap_or(false) && valid_replacement(&new).unwrap_or(false))
            .then_some(new)
    })
}

/// 仅提出已提交索引中的替代路径，交给系统壁纸模块处理当前桌面的引用。
/// 传入日期时只检查对应的横竖屏文件，不枚举整个目录。
pub(crate) async fn legacy_image_replacements(
    directory: &Path,
    date: Option<&str>,
) -> Result<Vec<(PathBuf, PathBuf)>> {
    let dir = fs::canonicalize(directory).await?;
    let mut candidates = Vec::new();
    if let Some(day) = date {
        anyhow::ensure!(
            day.len() == 8 && day.bytes().all(|b| b.is_ascii_digit()),
            "Invalid date"
        );
        for suffix in [".jpg", "r.jpg"] {
            let path = dir.join(format!("{day}{suffix}"));
            if fs::try_exists(&path).await? {
                candidates.push(path);
            }
        }
    } else {
        let mut entries = fs::read_dir(&dir).await?;
        while let Some(entry) = entries.next_entry().await? {
            let name = entry.file_name();
            if name.to_str().is_some_and(|name| {
                name.strip_suffix("r.jpg")
                    .or_else(|| name.strip_suffix(".jpg"))
                    .is_some_and(|day| day.len() == 8 && day.bytes().all(|b| b.is_ascii_digit()))
            }) {
                candidates.push(entry.path());
            }
        }
    }
    // 已完成清理的目录没有旧文件，后续启动无需重读索引。
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let Some(index) = get_index_manager(&dir).committed_index().await? else {
        return Ok(Vec::new());
    };
    Ok(tokio::task::spawn_blocking(move || {
        candidates
            .into_iter()
            .filter_map(|old| legacy_replacement(&index, &old).map(|new| (old, new)))
            .collect()
    })
    .await?)
}

/// 系统路径迁移后再次核对磁盘索引、文件内容和受保护路径，再移除日期旧名或已共享的冗余文件。
pub(crate) async fn cleanup_legacy_images(
    replacements: &[(PathBuf, PathBuf)],
    protected: &[PathBuf],
) -> Result<usize> {
    let Some(dir) = replacements.first().and_then(|pair| pair.0.parent()) else {
        return Ok(0);
    };
    let manager = get_index_manager(dir);
    let _guard = manager.cache.lock().await;
    let Some(index) = manager.committed_index().await? else {
        return Ok(0);
    };
    let canonical = dir.canonicalize()?;
    let candidates: Vec<_> = replacements
        .iter()
        .filter_map(|(old, new)| {
            let parent = old.parent()?;
            if (parent != dir && parent != canonical) || new.parent() != Some(parent) {
                return None;
            }
            Some((
                canonical.join(old.file_name()?),
                canonical.join(new.file_name()?),
            ))
        })
        .collect();
    let protected = protected.to_vec();
    tokio::task::spawn_blocking(move || {
        let protected: Vec<_> = protected
            .into_iter()
            .map(|path| path.canonicalize().unwrap_or(path))
            .collect();
        let mut removed = 0;
        for (old, new) in candidates {
            if protected
                .iter()
                .any(|path| path.as_os_str().eq_ignore_ascii_case(old.as_os_str()))
                || legacy_replacement(&index, &old).as_ref() != Some(&new)
            {
                continue;
            }
            match std::fs::remove_file(&old) {
                Ok(()) => removed += 1,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => log::warn!("无法清理已迁移的旧壁纸 {}: {e}", old.display()),
            }
        }
        Ok(removed)
    })
    .await?
}

/// 图片迁移和导入、导出的复制统计。
#[derive(Default)]
pub(crate) struct ImageCopyResult {
    pub copied: usize,
    pub skipped: usize,
    pub failed: usize,
}

/// 只复制源索引可以明确归属的图片。旧文件若对应同一天的多个市场就保留原样，按需重新下载。
pub(crate) async fn copy_wallpaper_images(
    index: &WallpaperIndex,
    source: &Path,
    target: &Path,
) -> Result<ImageCopyResult> {
    let mut stats = ImageCopyResult::default();
    let mut files = HashMap::new();
    let mut owners = HashMap::new();
    if index.uses_date_filenames() {
        for market in index.mkt.values() {
            for date in market.keys() {
                *owners.entry(date).or_insert(0usize) += 1;
            }
        }
    }
    for (market, items) in &index.mkt {
        for (date, wallpaper) in items {
            if !validate_wallpaper_mkt(wallpaper, market) {
                continue;
            }
            for portrait in [false, true] {
                let name = index.image_name(wallpaper, market, portrait);
                if owners.get(date) == Some(&1) {
                    let suffix = if portrait { "r" } else { "" };
                    files.insert(format!("{date}{suffix}.jpg"), name.clone());
                }
                if source != target {
                    files.insert(name.clone(), name);
                }
            }
        }
    }

    let mut entries = fs::read_dir(source).await?;
    while let Some(entry) = entries.next_entry().await? {
        let file_name = entry.file_name();
        let Some(destination) = file_name.to_str().and_then(|name| files.get(name)) else {
            continue;
        };
        if !entry.file_type().await?.is_file() || entry.metadata().await?.len() == 0 {
            stats.skipped += 1;
            continue;
        }
        let output = target.join(destination);
        // 迁移中断后目录里可能同时存在两种命名，始终优先使用已标明市场和来源的文件。
        let has_scoped_copy = file_name.to_str() != Some(destination.as_str())
            && source != target
            && fs::try_exists(source.join(destination)).await?;
        if has_scoped_copy {
            stats.skipped += 1;
            continue;
        }
        // try_exists 会跟随符号链接，把断链当作空闲路径，后续 rename 会覆盖它。
        match fs::symlink_metadata(&output).await {
            Ok(metadata) => {
                if source == target {
                    anyhow::ensure!(
                        metadata.is_file() && metadata.len() > 0,
                        "Invalid migration target: {}",
                        output.display()
                    );
                }
                stats.skipped += 1;
                continue;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }

        // 同目录迁移时保留原有系统壁纸路径。文件系统不支持硬链接时改用原子复制。
        let from = entry.path();
        if source == target {
            match fs::hard_link(&from, &output).await {
                Ok(()) => {
                    stats.copied += 1;
                    continue;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Err(e.into()),
                Err(_) => {}
            }
        }
        let temp = target.join(format!(
            "{destination}.{}.{}.tmp",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let copy = async {
            fs::copy(&from, &temp).await?;
            fs::rename(&temp, &output).await
        }
        .await;
        if let Err(e) = copy {
            let _ = fs::remove_file(&temp).await;
            log::warn!("Failed to copy {}: {e}", from.display());
            stats.failed += 1;
        } else {
            stats.copied += 1;
        }
    }
    Ok(stats)
}

/// 获取所有已下载的壁纸（使用索引）
///
/// 优先从索引加载，大幅提升性能。
///
/// # Arguments
/// * `directory` - 壁纸存储目录
/// * `mkt` - 市场代码（如 "zh-CN", "en-US", "ja-JP"）
pub async fn get_local_wallpapers(directory: &Path, mkt: &str) -> Result<Vec<LocalWallpaper>> {
    let manager = get_index_manager(directory);
    manager.get_all_wallpapers(mkt).await
}

/// 获取当前壁纸目录索引的快照（优先使用缓存）
///
/// 返回 `WallpaperIndex` 的克隆，适用于只读场景（如导出）。
pub async fn get_index_snapshot(directory: &Path) -> Result<WallpaperIndex> {
    let manager = get_index_manager(directory);
    manager.load_index().await
}

/// 验证壁纸数据的市场代码是否匹配
///
/// 检查 urlbase 字段中的市场代码是否与期望的 mkt 匹配。
/// urlbase 格式通常为：/th?id=OHR.xxx_ZH-CN1234567890 或 /th?id=OHR.xxx_EN-US1234567890
///
/// 验证规则：
/// - urlbase 为空：通过验证（向后兼容）
/// - urlbase 包含 `_XX-YY` 格式的 mkt 标记且与期望 mkt 的大写形式匹配：通过
/// - urlbase 包含其他 mkt 标记且不包含期望 mkt 标记：验证失败
/// - urlbase 不包含任何已知 mkt 标记：通过（不做限制）
///
/// # Arguments
/// * `wallpaper` - 要验证的壁纸数据
/// * `expected_mkt` - 期望的市场代码（如 "zh-CN", "en-US", "ja-JP"）
///
/// # Returns
/// `true` 表示通过验证，`false` 表示市场代码不匹配
/// 预计算的 mkt 大写标记集合（如 "_ZH-CN", "_EN-US" 等）
///
/// 使用 LazyLock 在首次访问时构建，避免每次调用 validate_wallpaper_mkt 时重复格式化。
static MKT_UPPERCASE_MARKERS: std::sync::LazyLock<Vec<String>> = std::sync::LazyLock::new(|| {
    crate::utils::SUPPORTED_MKTS
        .iter()
        .map(|mkt| format!("_{}", mkt.to_uppercase()))
        .collect()
});

pub(crate) fn validate_wallpaper_mkt(wallpaper: &LocalWallpaper, expected_mkt: &str) -> bool {
    // 如果 urlbase 为空，不进行验证（向后兼容）
    if wallpaper.urlbase.is_empty() {
        return true;
    }

    let expected_marker = format!("_{}", expected_mkt.to_uppercase());

    // 快速路径：如果包含期望的标记，直接通过
    if wallpaper.urlbase.contains(&expected_marker) {
        return true;
    }

    // 检查是否包含其他已知 mkt 标记
    let has_other_marker = MKT_UPPERCASE_MARKERS
        .iter()
        .any(|m| wallpaper.urlbase.contains(m.as_str()));

    // 没有任何 mkt 标记 → 通过（向后兼容）
    // 有其他 mkt 标记但不含期望的 → 失败
    !has_other_marker
}

/// 过滤 mkt 不匹配的壁纸，返回通过验证的壁纸列表
fn filter_wallpapers_by_mkt(wallpapers: Vec<LocalWallpaper>, mkt: &str) -> Vec<LocalWallpaper> {
    let mut validated = Vec::new();
    let mut filtered_count = 0;

    for wallpaper in wallpapers {
        if !validate_wallpaper_mkt(&wallpaper, mkt) {
            log::warn!(
                "跳过 mkt 不匹配的壁纸: end_date={}, urlbase={}, 期望 mkt={}",
                wallpaper.end_date,
                wallpaper.urlbase,
                mkt
            );
            filtered_count += 1;
            continue;
        }
        validated.push(wallpaper);
    }

    if filtered_count > 0 {
        log::warn!(
            "过滤了 {} 条 mkt 不匹配的壁纸数据（期望 mkt: {}）",
            filtered_count,
            mkt
        );
    }

    validated
}

/// 壁纸元数据保存结果
pub struct SaveMetadataResult {
    /// 通过 mkt 验证的条目数
    pub validated: usize,
    /// 实际新增的条目数（不含覆盖已存在的）
    pub new_count: usize,
}

/// 批量保存壁纸元数据（使用全局缓存的 IndexManager）
///
/// 一次性保存多个壁纸，比多次调用 `save_wallpaper_metadata` 效率高得多。
///
/// # Arguments
/// * `wallpapers` - 要保存的壁纸列表
/// * `directory` - 壁纸存储目录
/// * `mkt` - 市场代码（如 "zh-CN", "en-US", "ja-JP"）
pub async fn save_wallpapers_metadata(
    wallpapers: Vec<LocalWallpaper>,
    directory: &Path,
    mkt: &str,
) -> Result<SaveMetadataResult> {
    let validated = filter_wallpapers_by_mkt(wallpapers, mkt);
    let validated_count = validated.len();
    let manager = get_index_manager(directory);
    let new_count = manager.upsert_wallpapers(validated, mkt).await?;
    Ok(SaveMetadataResult {
        validated: validated_count,
        new_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::LocalWallpaper;

    #[test]
    fn test_validate_wallpaper_mkt_zh_cn() {
        let wallpaper_zh = LocalWallpaper {
            title: "测试".to_string(),
            copyright: "测试版权".to_string(),
            copyright_link: "https://example.com".to_string(),
            end_date: "20250102".to_string(),
            urlbase: "/th?id=OHR.Test_ZH-CN1234567890".to_string(),
        };

        assert!(validate_wallpaper_mkt(&wallpaper_zh, "zh-CN"));
        assert!(!validate_wallpaper_mkt(&wallpaper_zh, "en-US"));
    }

    #[test]
    fn test_validate_wallpaper_mkt_en_us() {
        let wallpaper_en = LocalWallpaper {
            title: "Test".to_string(),
            copyright: "Test Copyright".to_string(),
            copyright_link: "https://example.com".to_string(),
            end_date: "20250102".to_string(),
            urlbase: "/th?id=OHR.Test_EN-US1234567890".to_string(),
        };

        assert!(validate_wallpaper_mkt(&wallpaper_en, "en-US"));
        assert!(!validate_wallpaper_mkt(&wallpaper_en, "zh-CN"));
    }

    #[test]
    fn test_validate_wallpaper_mkt_ja_jp() {
        // 测试日语市场壁纸验证
        let wallpaper_jp = LocalWallpaper {
            title: "テスト".to_string(),
            copyright: "テスト著作権".to_string(),
            copyright_link: "https://example.com".to_string(),
            end_date: "20250102".to_string(),
            urlbase: "/th?id=OHR.Test_JA-JP1234567890".to_string(),
        };

        assert!(validate_wallpaper_mkt(&wallpaper_jp, "ja-JP"));
        assert!(!validate_wallpaper_mkt(&wallpaper_jp, "zh-CN"));
        assert!(!validate_wallpaper_mkt(&wallpaper_jp, "en-US"));
    }

    #[test]
    fn test_validate_wallpaper_mkt_empty_urlbase() {
        // 空 urlbase（向后兼容）应通过所有验证
        let wallpaper_empty = LocalWallpaper {
            title: "Test".to_string(),
            copyright: "Test Copyright".to_string(),
            copyright_link: "https://example.com".to_string(),
            end_date: "20250102".to_string(),
            urlbase: "".to_string(),
        };

        assert!(validate_wallpaper_mkt(&wallpaper_empty, "zh-CN"));
        assert!(validate_wallpaper_mkt(&wallpaper_empty, "en-US"));
        assert!(validate_wallpaper_mkt(&wallpaper_empty, "ja-JP"));
    }

    #[test]
    fn test_validate_wallpaper_mkt_no_marker() {
        // 不包含任何 mkt 标记的 urlbase 应通过验证
        let wallpaper_no_marker = LocalWallpaper {
            title: "Test".to_string(),
            copyright: "Test Copyright".to_string(),
            copyright_link: "https://example.com".to_string(),
            end_date: "20250102".to_string(),
            urlbase: "/th?id=OHR.Test1234567890".to_string(),
        };

        assert!(validate_wallpaper_mkt(&wallpaper_no_marker, "zh-CN"));
        assert!(validate_wallpaper_mkt(&wallpaper_no_marker, "en-US"));
        assert!(validate_wallpaper_mkt(&wallpaper_no_marker, "ja-JP"));
    }

    #[test]
    fn test_get_default_wallpaper_directory() {
        let dir_result = get_default_wallpaper_directory();
        assert!(
            dir_result.is_ok(),
            "Failed to get default wallpaper directory. OS: {:?}, HOME: {:?}, Result: {:?}",
            std::env::consts::OS,
            std::env::var("HOME").ok(),
            dir_result.as_ref().err()
        );
        let dir = dir_result.unwrap();
        assert!(
            dir.to_string_lossy().contains("Bing Wallpaper Now"),
            "Directory path {:?} does not contain expected segment 'Bing Wallpaper Now'",
            dir
        );
    }

    fn sample(date: &str, urlbase: &str) -> LocalWallpaper {
        LocalWallpaper {
            title: "Sample".into(),
            copyright: String::new(),
            copyright_link: String::new(),
            end_date: date.into(),
            urlbase: urlbase.into(),
        }
    }

    fn temp_dir(name: &str) -> PathBuf {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("bw_{name}_{unique}"))
    }

    fn sample_jpeg(shade: u8) -> Vec<u8> {
        let mut encoded = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(16, 9, image::Rgb([shade; 3]))
            .write_to(&mut encoded, image::ImageFormat::Jpeg)
            .unwrap();
        encoded.into_inner()
    }

    #[tokio::test]
    async fn cleanup_runs_only_after_commit_and_preserves_current_wallpaper() {
        let dir = temp_dir("cleanup_v5");
        fs::create_dir_all(&dir).await.unwrap();
        let dir = dir.canonicalize().unwrap();
        let manager = IndexManager::new(dir.clone());
        let mut index = WallpaperIndex::new();
        index.version = 5;
        let item = sample("20240101", "first");
        index.upsert_wallpapers_for_mkt("zh-CN", vec![item.clone()]);
        manager.save_index(&index).await.unwrap();
        let old = dir.join("20240101.jpg");
        let old_vertical = dir.join("20240101r.jpg");
        let new = get_wallpaper_path(&dir, &item, "zh-CN", false);
        let new_vertical = get_wallpaper_path(&dir, &item, "zh-CN", true);
        let data = sample_jpeg(80);
        fs::write(&old, &data).await.unwrap();
        fs::write(&old_vertical, &data).await.unwrap();
        // 模拟图片已完成复制，但索引尚未原子提交。
        fs::write(&new, &data).await.unwrap();
        let pair = (old.clone(), new.clone());
        assert!(
            legacy_image_replacements(&dir, None)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            cleanup_legacy_images(std::slice::from_ref(&pair), &[])
                .await
                .unwrap(),
            0
        );
        assert!(old.exists());
        assert_eq!(manager.load_index().await.unwrap().version, 6);
        let replacements = legacy_image_replacements(&dir, None).await.unwrap();
        assert_eq!(replacements.len(), 2);
        assert!(replacements.contains(&pair));
        assert_eq!(
            cleanup_legacy_images(&replacements, std::slice::from_ref(&old))
                .await
                .unwrap(),
            1
        );
        assert!(old.exists());
        assert!(!old_vertical.exists());
        assert_eq!(fs::read(&new_vertical).await.unwrap(), data);
        assert_eq!(cleanup_legacy_images(&replacements, &[]).await.unwrap(), 1);
        assert_eq!(cleanup_legacy_images(&replacements, &[]).await.unwrap(), 0);
        assert!(!old.exists());
        assert_eq!(fs::read(&new).await.unwrap(), data);
        fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn cleanup_requires_matching_market_bytes_direction_and_a_live_index() {
        let dir = temp_dir("cleanup_market");
        fs::create_dir_all(&dir).await.unwrap();
        let dir = dir.canonicalize().unwrap();
        let mut index = WallpaperIndex::new();
        let a = sample("20240101", "first");
        let b = sample("20240101", "second");
        index.upsert_wallpapers_for_mkt("en-US", vec![a.clone()]);
        index.upsert_wallpapers_for_mkt("zh-CN", vec![b.clone()]);
        let manager = IndexManager::new(dir.clone());
        manager.save_index(&index).await.unwrap();
        let path = dir.join("20240101.jpg");
        let wrong = get_wallpaper_path(&dir, &a, "en-US", false);
        let correct = get_wallpaper_path(&dir, &b, "zh-CN", false);
        let expected = sample_jpeg(40);
        fs::write(&path, &expected).await.unwrap();
        fs::write(&wrong, sample_jpeg(120)).await.unwrap();
        fs::write(get_wallpaper_path(&dir, &a, "en-US", true), &expected)
            .await
            .unwrap();
        assert!(
            legacy_image_replacements(&dir, None)
                .await
                .unwrap()
                .is_empty()
        );
        fs::write(&correct, &expected).await.unwrap();
        let candidates = legacy_image_replacements(&dir, Some("20240101"))
            .await
            .unwrap();
        assert_eq!(candidates, vec![(path.clone(), correct.clone())]);
        assert!(
            legacy_image_replacements(&dir, Some("20240102"))
                .await
                .unwrap()
                .is_empty()
        );
        // 用户在切换桌面期间替换文件，不能沿用过期的字节比较结果。
        fs::write(&correct, sample_jpeg(180)).await.unwrap();
        assert_eq!(cleanup_legacy_images(&candidates, &[]).await.unwrap(), 0);
        fs::write(&correct, &expected).await.unwrap();
        manager.save_index(&WallpaperIndex::new()).await.unwrap();
        assert_eq!(cleanup_legacy_images(&candidates, &[]).await.unwrap(), 0);
        assert_eq!(fs::read(&path).await.unwrap(), expected);
        manager.save_index(&index).await.unwrap();
        assert_eq!(cleanup_legacy_images(&candidates, &[]).await.unwrap(), 1);
        assert!(!path.exists());
        assert!(correct.exists() && wrong.exists());
        fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn cleanup_rejects_invalid_or_unrelated_files() {
        let dir = temp_dir("cleanup_invalid");
        fs::create_dir_all(&dir).await.unwrap();
        let mut index = WallpaperIndex::new();
        let item = sample("20240101", "first");
        index.upsert_wallpapers_for_mkt("zh-CN", vec![item.clone()]);
        IndexManager::new(dir.clone())
            .save_index(&index)
            .await
            .unwrap();
        let old = dir.join("20240101.jpg");
        let new = get_wallpaper_path(&dir, &item, "zh-CN", false);
        fs::write(&old, b"not an image").await.unwrap();
        fs::write(&new, b"not an image").await.unwrap();
        fs::write(dir.join("20240102.jpg"), sample_jpeg(80))
            .await
            .unwrap();
        assert!(
            legacy_image_replacements(&dir, None)
                .await
                .unwrap()
                .is_empty()
        );
        fs::remove_file(&new).await.unwrap();
        fs::create_dir(&new).await.unwrap();
        assert!(
            legacy_image_replacements(&dir, None)
                .await
                .unwrap()
                .is_empty()
        );
        #[cfg(unix)]
        {
            fs::remove_dir(&new).await.unwrap();
            fs::write(&old, sample_jpeg(80)).await.unwrap();
            std::os::unix::fs::symlink(&old, &new).unwrap();
            assert!(
                legacy_image_replacements(&dir, None)
                    .await
                    .unwrap()
                    .is_empty()
            );
        }
        assert!(old.exists() && dir.join("20240102.jpg").exists());
        fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn identical_photos_outside_the_migration_mapping_are_never_removed() {
        let dir = temp_dir("unrelated_jpg");
        let other = dir.join("other");
        fs::create_dir_all(&other).await.unwrap();
        let mut index = WallpaperIndex::new();
        let item = sample("20240101", "first");
        index.upsert_wallpapers_for_mkt("zh-CN", vec![item.clone()]);
        IndexManager::new(dir.clone())
            .save_index(&index)
            .await
            .unwrap();
        let target = get_wallpaper_path(&dir, &item, "zh-CN", false);
        let data = sample_jpeg(90);
        fs::write(&target, &data).await.unwrap();
        let unrelated = [
            dir.join("20240101_family.jpg"),
            dir.join("20240101.jpg.jpg"),
            dir.join("20240102.jpg"),
            dir.join("20240101r.jpg"),
            other.join("20240101.jpg"),
        ];
        let mut attempted = Vec::new();
        for path in &unrelated {
            fs::write(path, &data).await.unwrap();
            attempted.push((path.clone(), target.clone()));
        }
        assert!(
            legacy_image_replacements(&dir, None)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(cleanup_legacy_images(&attempted, &[]).await.unwrap(), 0);
        assert!(unrelated.iter().all(|path| path.exists()));
        fs::remove_dir_all(dir).await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_dangling_link_must_not_be_overwritten_by_migration_or_export() {
        let dir = temp_dir("dangling_link");
        let target = dir.join("backup");
        fs::create_dir_all(&target).await.unwrap();
        let mut index = WallpaperIndex::new();
        index.version = 5;
        let item = sample("20240101", "first");
        index.upsert_wallpapers_for_mkt("zh-CN", vec![item.clone()]);
        let manager = IndexManager::new(dir.clone());
        manager.save_index(&index).await.unwrap();
        let name = wallpaper_file_name(&item, "zh-CN", false);
        fs::write(dir.join("20240101.jpg"), sample_jpeg(50))
            .await
            .unwrap();
        std::os::unix::fs::symlink(dir.join("absent"), dir.join(&name)).unwrap();
        std::os::unix::fs::symlink(target.join("absent"), target.join(&name)).unwrap();
        assert!(manager.load_index().await.is_err());
        assert_eq!(
            IndexManager::load_external_index(&dir)
                .await
                .unwrap()
                .version,
            5
        );
        assert!(dir.join(&name).is_symlink());
        fs::remove_file(dir.join(&name)).await.unwrap();
        let result = copy_wallpaper_images(&index, &dir, &target).await.unwrap();
        assert_eq!(result.copied, 0);
        assert!(target.join(&name).is_symlink());
        fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn cleanup_of_scoped_duplicates_requires_committed_shared_mapping() {
        let dir = temp_dir("cleanup_shared");
        let export = dir.join("export");
        fs::create_dir_all(&export).await.unwrap();
        let mut index = WallpaperIndex::new();
        let first = sample("20240101", "first");
        let second = sample("20240101", "second");
        index.upsert_wallpapers_for_mkt("en-US", vec![first.clone()]);
        index.upsert_wallpapers_for_mkt("zh-CN", vec![second.clone()]);
        let manager = IndexManager::new(dir.clone());
        manager.save_index(&index).await.unwrap();
        let name = wallpaper_file_name(&first, "en-US", false);
        let shared = wallpaper_file_name(&second, "zh-CN", false);
        let from = dir.join(&name);
        let to = dir.join(&shared);
        let pair = [(from.clone(), to.clone())];
        let data = sample_jpeg(55);
        fs::write(&from, &data).await.unwrap();
        fs::write(&to, &data).await.unwrap();
        assert_eq!(cleanup_legacy_images(&pair, &[]).await.unwrap(), 0);
        index.shared_images.insert(name, shared.clone());
        manager.save_index(&index).await.unwrap();
        assert!(
            legacy_image_replacements(&dir, None)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            cleanup_legacy_images(&pair, std::slice::from_ref(&from))
                .await
                .unwrap(),
            0
        );
        assert_eq!(cleanup_legacy_images(&pair, &[]).await.unwrap(), 1);
        assert!(!from.exists());
        assert!(wallpaper_for_file(&dir, &to, "en-US").await.is_ok());
        assert!(wallpaper_for_file(&dir, &to, "zh-CN").await.is_ok());
        let stats = copy_wallpaper_images(&index, &dir, &export).await.unwrap();
        assert_eq!(stats.copied, 1);
        assert_eq!(fs::read(export.join(shared)).await.unwrap(), data);
        fs::remove_dir_all(dir).await.unwrap();
    }

    #[test]
    fn names_separate_market_orientation_and_source() {
        let wallpaper = sample("20240315", "hello");
        let name = wallpaper_file_name(&wallpaper, "zh-CN", false);
        assert_eq!(name, "20240315_zh-CN_a430d84680aabd0b.jpg");
        assert_eq!(
            wallpaper_file_name(&wallpaper, "zh-CN", true),
            "20240315_zh-CN_a430d84680aabd0br.jpg"
        );
        assert_ne!(name, wallpaper_file_name(&wallpaper, "en-US", false));
        assert_ne!(
            name,
            wallpaper_file_name(&sample("20240315", "world"), "zh-CN", false)
        );
        assert!(!valid_cache_key("2024/315", "en-US"));
        assert!(!valid_cache_key("20240315", "../.."));
    }

    #[tokio::test]
    async fn only_accepts_paths_matching_the_active_market_and_source() {
        let dir = temp_dir("lookup");
        let wallpaper = sample("20240315", "hello");
        for market in ["zh-CN", "en-US"] {
            save_wallpapers_metadata(vec![wallpaper.clone()], &dir, market)
                .await
                .unwrap();
        }
        let portrait = get_wallpaper_path(&dir, &wallpaper, "zh-CN", true);
        assert!(
            wallpaper_for_file(&dir, &portrait, "zh-CN")
                .await
                .unwrap()
                .1
        );
        assert!(wallpaper_for_file(&dir, &portrait, "en-US").await.is_err());
        assert!(
            wallpaper_for_file(&dir, &dir.join("20240315.jpg"), "en-US")
                .await
                .is_err()
        );
        let old = get_wallpaper_path(&dir, &sample("20240315", "old"), "zh-CN", true);
        assert!(wallpaper_for_file(&dir, &old, "zh-CN").await.is_err());
        fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn migration_and_external_copy_only_use_unambiguous_legacy_images() {
        let source = temp_dir("legacy");
        let backup = source.join("export");
        fs::create_dir_all(&backup).await.unwrap();
        let mut index = WallpaperIndex::new();
        let unique = sample("20240101", "first");
        let shared = sample("20240102", "second");
        index.upsert_wallpapers_for_mkt("zh-CN", vec![unique.clone(), shared.clone()]);
        index.upsert_wallpapers_for_mkt("en-US", vec![sample("20240102", "third")]);
        let mut legacy = serde_json::to_value(&index).unwrap();
        legacy["version"] = serde_json::json!(5);
        fs::write(source.join("index.json"), legacy.to_string())
            .await
            .unwrap();
        for name in [
            "20240101.jpg",
            "20240101r.jpg",
            "20240102.jpg",
            "20240103.jpg",
        ] {
            fs::write(source.join(name), name).await.unwrap();
        }

        let external = IndexManager::load_external_index(&source).await.unwrap();
        let result = copy_wallpaper_images(&external, &source, &backup)
            .await
            .unwrap();
        assert_eq!(result.copied, 2);
        let migrated = get_index_snapshot(&source).await.unwrap();
        assert_eq!(migrated.version, 6);
        assert!(!source.join("index.json.v5.bak").exists());
        assert!(source.join("20240101.jpg").exists());
        assert!(source.join("20240102.jpg").exists());
        for dir in [&source, &backup] {
            let horizontal = get_wallpaper_path(dir, &unique, "zh-CN", false);
            let vertical = get_wallpaper_path(dir, &unique, "zh-CN", true);
            assert_eq!(
                fs::read_to_string(horizontal).await.unwrap(),
                "20240101.jpg"
            );
            assert_eq!(fs::read_to_string(vertical).await.unwrap(), "20240101r.jpg");
            assert!(!get_wallpaper_path(dir, &shared, "zh-CN", false).exists());
        }
        // 同一日期图源更改后不得再次把旧图片复用到新路径。
        let replacement = sample("20240101", "new");
        save_wallpapers_metadata(vec![replacement.clone()], &source, "zh-CN")
            .await
            .unwrap();
        get_index_snapshot(&source).await.unwrap();
        assert!(!get_wallpaper_path(&source, &replacement, "zh-CN", false).exists());
        fs::remove_dir_all(source).await.unwrap();
    }

    #[tokio::test]
    async fn v5_to_v6_preserves_all_market_metadata_and_only_changes_the_version() {
        let dir = temp_dir("index_v5_to_v6");
        fs::create_dir_all(&dir).await.unwrap();
        let path = dir.join("index.json");
        let mut expected = serde_json::json!({
            "version": 5,
            "last_updated": "2026-02-17T01:02:03.123Z",
            "mkt": {
                "zh-CN": {
                    "20260217": {"d":"20260217","t":"春节","c":"中国 (作者)","l":"https://www.bing.com/?q=1","u":"/th?id=OHR.Spring_ZH-CN1234567890"},
                    "20260218": {"d":"20260218","t":"山谷","c":"山谷","l":"","u":"/th?id=OHR.Valley_ZH-CN1234567890"}
                },
                "en-US": {
                    "20260217": {"d":"20260217","t":"Lanterns","c":"Lanterns","l":"https://www.bing.com/?q=2","u":"/th?id=OHR.Lanterns_EN-US1234567890"}
                }
            }
        });
        fs::write(&path, expected.to_string()).await.unwrap();
        fs::write(dir.join("20260217.jpg"), b"ambiguous")
            .await
            .unwrap();
        fs::write(dir.join("20260218.jpg"), b"unique")
            .await
            .unwrap();
        let migrated = IndexManager::new(dir.clone()).load_index().await.unwrap();
        expected["version"] = serde_json::json!(6);
        let saved: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).await.unwrap()).unwrap();
        assert_eq!(saved, expected);
        assert_eq!(serde_json::to_value(&migrated).unwrap(), expected);
        let unique = get_wallpaper_path(&dir, &migrated.mkt["zh-CN"]["20260218"], "zh-CN", false);
        assert_eq!(fs::read(unique).await.unwrap(), b"unique");
        for market in ["zh-CN", "en-US"] {
            let image = &migrated.mkt[market]["20260217"];
            assert!(!get_wallpaper_path(&dir, image, market, false).exists());
        }
        assert_eq!(
            fs::read(dir.join("20260217.jpg")).await.unwrap(),
            b"ambiguous"
        );
        fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn transitional_v5_does_not_reassign_an_old_image_to_a_new_source() {
        let dir = temp_dir("v5_scoped");
        fs::create_dir_all(&dir).await.unwrap();
        let mut index = WallpaperIndex::new();
        let replacement = sample("20240101", "replacement");
        index.upsert_wallpapers_for_mkt("zh-CN", vec![replacement.clone()]);
        let mut json = serde_json::to_value(&index).unwrap();
        json["version"] = serde_json::json!(5);
        json["scoped_images"] = serde_json::json!(true);
        fs::write(dir.join("index.json"), json.to_string())
            .await
            .unwrap();
        fs::write(dir.join("20240101.jpg"), b"previous source")
            .await
            .unwrap();

        let migrated = get_index_snapshot(&dir).await.unwrap();
        assert_eq!(migrated.version, 6);
        assert!(!get_wallpaper_path(&dir, &replacement, "zh-CN", false).exists());
        let saved: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.join("index.json")).await.unwrap()).unwrap();
        assert_eq!(saved["version"], 6);
        assert!(saved.get("scoped_images").is_none());
        assert_eq!(saved["mkt"], json["mkt"]);
        fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn interrupted_migration_resumes_without_rewriting_completed_files_or_index() {
        let dir = temp_dir("resume_migration");
        fs::create_dir_all(&dir).await.unwrap();
        let mut index = WallpaperIndex::new();
        index.version = 5;
        let first = sample("20240101", "first");
        let second = sample("20240102", "second");
        index.upsert_wallpapers_for_mkt("zh-CN", vec![first.clone(), second.clone()]);
        let original = serde_json::to_vec(&index).unwrap();
        let path = dir.join("index.json");
        fs::write(&path, &original).await.unwrap();
        let complete = get_wallpaper_path(&dir, &first, "zh-CN", false);
        let pending = get_wallpaper_path(&dir, &second, "zh-CN", false);
        fs::write(dir.join("20240101.jpg"), b"legacy")
            .await
            .unwrap();
        fs::write(dir.join("20240102.jpg"), b"second")
            .await
            .unwrap();
        fs::write(&complete, b"already migrated").await.unwrap();
        fs::create_dir(&pending).await.unwrap();

        let manager = IndexManager::new(dir.clone());
        assert!(manager.load_index().await.is_err());
        assert_eq!(fs::read(&path).await.unwrap(), original);
        fs::remove_dir(&pending).await.unwrap();
        assert_eq!(manager.load_index().await.unwrap().version, 6);
        assert_eq!(fs::read(&complete).await.unwrap(), b"already migrated");
        assert_eq!(fs::read(&pending).await.unwrap(), b"second");
        assert!(!dir.join("index.json.v5.bak").exists());

        // 额外空白可检测第二次启动是否重新序列化了已完成的索引。
        let committed = format!("{}\n", fs::read_to_string(&path).await.unwrap());
        fs::write(&path, &committed).await.unwrap();
        let reopened = IndexManager::new(dir.clone()).load_index().await.unwrap();
        assert_eq!(reopened.version, 6);
        assert_eq!(fs::read_to_string(&path).await.unwrap(), committed);
        fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn transfers_both_markets_without_overwriting_existing_files() {
        let source = temp_dir("transfer");
        let target = source.join("target");
        fs::create_dir_all(&target).await.unwrap();
        let mut index = WallpaperIndex::new();
        let wallpaper = sample("20240101", "hello");
        for market in ["zh-CN", "en-US"] {
            index.upsert_wallpapers_for_mkt(market, vec![wallpaper.clone()]);
            fs::write(
                get_wallpaper_path(&source, &wallpaper, market, false),
                market,
            )
            .await
            .unwrap();
        }
        // 部分迁移过的旧目录同时有日期命名的旧文件和精确匹配的新文件。
        index.version = 5;
        let second_day = sample("20240102", "second");
        index.upsert_wallpapers_for_mkt("zh-CN", vec![second_day.clone()]);
        fs::write(source.join("20240102.jpg"), "old").await.unwrap();
        fs::write(
            get_wallpaper_path(&source, &second_day, "zh-CN", false),
            "new",
        )
        .await
        .unwrap();
        let copied = copy_wallpaper_images(&index, &source, &target)
            .await
            .unwrap();
        assert_eq!(copied.copied, 3);
        assert_eq!(
            fs::read_to_string(get_wallpaper_path(&target, &second_day, "zh-CN", false))
                .await
                .unwrap(),
            "new"
        );
        for market in ["zh-CN", "en-US"] {
            assert_eq!(
                fs::read_to_string(get_wallpaper_path(&target, &wallpaper, market, false))
                    .await
                    .unwrap(),
                market
            );
        }
        let second = copy_wallpaper_images(&index, &source, &target)
            .await
            .unwrap();
        assert_eq!(second.skipped, 4);
        fs::remove_dir_all(source).await.unwrap();
    }
}
