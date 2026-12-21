//! 只读检查当前目录及已提交的 v6 索引。扫描结果仅供规划，文件可能在下载期间改变。
use crate::{
    models::{LocalWallpaper, WallpaperIndex},
    storage,
};
use anyhow::{Result, ensure};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::{self, Cursor, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

#[derive(Debug, Default)]
pub(crate) struct Scan {
    /// 旧名不代表图片归属。保留无法认领或损坏的日期文件供最终报告。
    pub(crate) legacy: Vec<PathBuf>,
    /// 每个物理目标仅一个任务，包括已确认损坏的目标。
    pub(crate) missing: Vec<RepairImage>,
    pub(crate) invalid: Vec<PathBuf>,
    pub(crate) skipped: usize,
}

#[derive(Debug)]
pub(crate) struct RepairImage {
    pub(crate) market: String,
    pub(crate) item: LocalWallpaper,
    pub(crate) portrait: bool,
    pub(crate) path: PathBuf,
}

/// 不能用下载时严格的 JPEG 末尾标记校验判定旧图损坏，合法图片也可能有尾随数据。
fn decode_failed(path: &Path) -> io::Result<bool> {
    if !path.symlink_metadata()?.is_file() {
        return Err(io::Error::other("图片不是普通文件"));
    }
    let mut file = fs::File::open(path)?;
    let meta = file.metadata()?;
    if meta.len() == 0 {
        return Ok(true);
    }
    // image 的 JPEG 解码器读取整个输入，即使只查尺寸也必须先限制传入的数据。
    const HEADER_BYTES: u64 = 64 * 1024;
    const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
    let mut bytes = vec![0; meta.len().min(HEADER_BYTES) as usize];
    file.read_exact(&mut bytes)?;
    if bytes.starts_with(&[0xff, 0xd8]) {
        let mut end = [0; 2];
        file.seek(SeekFrom::End(-2))?;
        file.read_exact(&mut end)?;
        if end == [0xff, 0xd9]
            && image::ImageReader::with_format(Cursor::new(&bytes), image::ImageFormat::Jpeg)
                .into_dimensions()
                .is_ok_and(|(w, h)| w > 0 && h > 0)
        {
            return Ok(false);
        }
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err(io::Error::other("超过修复扫描的解码上限"));
    }
    file.seek(SeekFrom::Start(bytes.len() as u64))?;
    file.take(meta.len() + 1 - bytes.len() as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 != meta.len() {
        return Err(io::Error::other("检查期间文件发生变化"));
    }
    let mut reader = image::ImageReader::with_format(Cursor::new(bytes), image::ImageFormat::Jpeg)
        .with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(128 * 1024 * 1024);
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    reader.limits(limits);
    match reader.decode() {
        Ok(_) => Ok(false),
        Err(image::ImageError::Decoding(_)) => Ok(true),
        // 权限、读取、资源限制或编解码器不支持都不能作为覆盖原图的依据。
        Err(error) => Err(io::Error::other(error)),
    }
}

/// 替换前再次检查原图，无法确认损坏时保留文件。
pub(crate) fn confirmed_invalid(path: &Path) -> bool {
    decode_failed(path).unwrap_or(false)
}

fn image_stem(name: &str) -> Option<(&str, bool)> {
    let stem = name.strip_suffix(".jpg")?;
    Some((stem.strip_suffix('r').unwrap_or(stem), stem.ends_with('r')))
}

fn is_scoped_name(stem: &str) -> bool {
    let Some((day, rest)) = stem.split_once('_') else {
        return false;
    };
    let Some((market, id)) = rest.split_once('_') else {
        return false;
    };
    storage::valid_cache_key(day, market)
        && id.len() == 16
        && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// 在阻塞线程扫描图库一级目录。共享文件优先采用实际拥有该文件名的市场。
pub(crate) fn scan(directory: &Path, index: &WallpaperIndex) -> Result<Scan> {
    ensure!(
        index.version == WallpaperIndex::VERSION,
        "必须先完成索引迁移"
    );
    ensure!(directory.symlink_metadata()?.is_dir(), "图库必须是普通目录");
    let mut result = Scan::default();
    let mut targets = BTreeMap::new();
    for (market, items) in &index.mkt {
        for (day, item) in items {
            if day != &item.end_date
                || !storage::valid_cache_key(day, market)
                || !storage::validate_wallpaper_mkt(item, market)
            {
                result.skipped += 1;
                continue;
            }
            for portrait in [false, true] {
                let name = index.image_name(item, market, portrait);
                if !targets.contains_key(&name)
                    || name == storage::wallpaper_file_name(item, market, portrait)
                {
                    targets.insert(name, (market, item, portrait));
                }
            }
        }
    }

    let mut old_portraits = HashSet::new();
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let filename = entry.file_name();
        let Some(name) = filename.to_str() else {
            continue;
        };
        let Some((stem, portrait)) = image_stem(name) else {
            continue;
        };
        let path = entry.path();
        if let Some((market, item, portrait)) = targets.remove(name) {
            match decode_failed(&path) {
                Ok(false) => {}
                Ok(true) => {
                    result.invalid.push(path.clone());
                    result.missing.push(RepairImage {
                        market: market.clone(),
                        item: item.clone(),
                        portrait,
                        path,
                    });
                }
                Err(_) => result.skipped += 1,
            }
        } else if stem.len() == 8 && stem.bytes().all(|byte| byte.is_ascii_digit()) {
            if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                result.skipped += 1;
                continue;
            }
            if portrait {
                old_portraits.insert(stem.to_owned());
            }
            result.legacy.push(path);
        } else if is_scoped_name(stem) {
            result.skipped += 1;
        }
    }

    for (name, (market, item, portrait)) in targets {
        if portrait && !old_portraits.contains(&item.end_date) {
            continue;
        }
        let path = directory.join(name);
        // 防止目录枚举后有新文件写入，或大小写不敏感的文件系统已存在同名文件。
        match path.symlink_metadata() {
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                result.missing.push(RepairImage {
                    market: market.clone(),
                    item: item.clone(),
                    portrait,
                    path,
                });
            }
            _ => result.skipped += 1,
        }
    }
    result.legacy.sort();
    result.invalid.sort();
    result.missing.sort_by(|a, b| {
        b.item
            .end_date
            .cmp(&a.item.end_date)
            .then(a.path.cmp(&b.path))
    });
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_http::jpeg;

    fn add(index: &mut WallpaperIndex, market: &str, date: &str) -> LocalWallpaper {
        let item = LocalWallpaper {
            title: String::new(),
            copyright: String::new(),
            copyright_link: String::new(),
            end_date: date.to_owned(),
            urlbase: format!("/th?id=OHR.Example_{}1234567890", market.to_uppercase()),
        };
        index.upsert_wallpapers_for_mkt(market, vec![item.clone()]);
        item
    }

    #[test]
    fn scans_all_markets_and_only_requests_portraits_for_matching_legacy_dates() {
        let gallery = tempfile::tempdir().unwrap();
        let dir = gallery.path();
        let mut index = WallpaperIndex::new();
        add(&mut index, "en-US", "20241001");
        add(&mut index, "zh-CN", "20241001");
        add(&mut index, "zh-CN", "20241002");
        index.mkt["zh-CN"]["20241002"].urlbase.clear();
        let old = dir.join("20241001r.jpg");
        let unknown = dir.join("20241003.jpg");
        fs::write(&old, jpeg(10)).unwrap();
        fs::write(&unknown, b"unclaimed").unwrap();
        for private in [
            "family.jpg",
            "my_20241001.jpg",
            "20241001.jpg.bak",
            "2024100R.jpg",
        ] {
            fs::write(dir.join(private), b"private").unwrap();
        }
        let result = scan(dir, &index).unwrap();
        assert_eq!(result.legacy, [old, unknown.clone()]);
        assert_eq!(result.skipped, 0);
        assert_eq!(result.missing.len(), 5);
        assert!(result.missing[0].item.urlbase.is_empty());
        assert!(!result.missing[0].portrait);
        for market in ["en-US", "zh-CN"] {
            assert!(
                result
                    .missing
                    .iter()
                    .any(|job| job.market == market && job.portrait)
            );
        }
        assert_eq!(fs::read(unknown).unwrap(), b"unclaimed");
    }

    #[test]
    fn a_shared_target_has_one_job_and_prefers_its_own_market() {
        let gallery = tempfile::tempdir().unwrap();
        let dir = gallery.path();
        let mut index = WallpaperIndex::new();
        let a = add(&mut index, "en-US", "20241001");
        let b = add(&mut index, "zh-CN", "20241001");
        let name = index.image_name(&b, "zh-CN", false);
        index.shared_images.insert(
            storage::wallpaper_file_name(&a, "en-US", false),
            name.clone(),
        );
        let target = dir.join(name);
        let result = scan(dir, &index).unwrap();
        assert_eq!(result.missing.len(), 1);
        assert_eq!(result.missing[0].path, target);
        assert_eq!(result.missing[0].market, "zh-CN");
        fs::write(&target, []).unwrap();
        let result = scan(dir, &index).unwrap();
        assert_eq!(result.invalid, std::slice::from_ref(&target));
        assert_eq!(result.missing.len(), 1);
        fs::write(&target, jpeg(42)).unwrap();
        assert!(scan(dir, &index).unwrap().missing.is_empty());
        // 共享引用失效时，注册阶段会移除别名。扫描必须重新解析最新快照。
        index.shared_images.clear();
        let result = scan(dir, &index).unwrap();
        assert_eq!(result.missing.len(), 1);
        assert_eq!(result.missing[0].market, "en-US");
    }

    #[test]
    fn confirms_damage_but_preserves_decodable_jpeg_with_trailing_data() {
        let gallery = tempfile::tempdir().unwrap();
        let dir = gallery.path();
        let mut index = WallpaperIndex::new();
        let item = add(&mut index, "zh-CN", "20241001");
        let landscape = dir.join(index.image_name(&item, "zh-CN", false));
        let portrait = dir.join(index.image_name(&item, "zh-CN", true));
        let mut image = jpeg(120);
        image.extend_from_slice(b"metadata");
        fs::write(&landscape, &image).unwrap();
        fs::write(&portrait, b"bad").unwrap();
        let result = scan(dir, &index).unwrap();
        assert_eq!(result.missing.len(), 1);
        assert!(result.missing[0].portrait);
        assert_eq!(result.invalid, std::slice::from_ref(&portrait));
        assert!(confirmed_invalid(&portrait));
        assert_eq!(fs::read(&portrait).unwrap(), b"bad");
        fs::write(&portrait, &image).unwrap();
        assert!(!confirmed_invalid(&portrait));
        assert!(scan(dir, &index).unwrap().invalid.is_empty());
        assert_eq!(fs::read(landscape).unwrap(), image);
    }

    #[test]
    fn skips_unsafe_keys_nonfiles_orphans_and_oversized_suspect_images() {
        let gallery = tempfile::tempdir().unwrap();
        let dir = gallery.path();
        let mut index = WallpaperIndex::new();
        add(&mut index, "../escape", "20241001");
        let item = add(&mut index, "zh-CN", "20241002");
        let target = dir.join(index.image_name(&item, "zh-CN", false));
        fs::File::create(&target)
            .unwrap()
            .set_len(65 * 1024 * 1024)
            .unwrap();
        let portrait = dir.join(index.image_name(&item, "zh-CN", true));
        fs::create_dir(&portrait).unwrap();
        fs::write(portrait.join("20241002.jpg"), b"not part of gallery").unwrap();
        fs::write(dir.join("20231231_en-US_0123456789abcdef.jpg"), jpeg(0)).unwrap();
        let result = scan(dir, &index).unwrap();
        assert_eq!(result.skipped, 4);
        assert!(result.legacy.is_empty());
        assert!(result.invalid.is_empty());
        assert!(result.missing.is_empty());
        assert!(!confirmed_invalid(&target));
        assert!(!confirmed_invalid(&portrait));
        index.version = 5;
        assert!(scan(dir, &index).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn never_follows_links_including_broken_links() {
        use std::os::unix::fs::symlink;
        let gallery = tempfile::tempdir().unwrap();
        let dir = gallery.path();
        let mut index = WallpaperIndex::new();
        let item = add(&mut index, "en-US", "20241001");
        let private = dir.join("family.jpg");
        fs::write(&private, b"private").unwrap();
        let landscape = dir.join(index.image_name(&item, "en-US", false));
        symlink(&private, &landscape).unwrap();
        symlink(
            dir.join("missing"),
            dir.join(index.image_name(&item, "en-US", true)),
        )
        .unwrap();
        symlink(&private, dir.join("20241001r.jpg")).unwrap();
        let result = scan(dir, &index).unwrap();
        assert!(result.legacy.is_empty());
        assert!(result.invalid.is_empty());
        assert!(result.missing.is_empty());
        assert_eq!(result.skipped, 3);
        assert!(!confirmed_invalid(&landscape));
        assert_eq!(fs::read(private).unwrap(), b"private");
    }
}
