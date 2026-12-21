use anyhow::{Context, Result};
use log::{error, info};
use reqwest::Client;
use std::path::Path;
use std::sync::LazyLock;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::fs;
use tokio::io::AsyncWriteExt;

/// 全局 HTTP 客户端，复用连接池
pub(crate) static HTTP_CLIENT: LazyLock<Client> = LazyLock::new(|| {
    Client::builder()
        .pool_max_idle_per_host(4)
        .tcp_nodelay(true)
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(60))
        .user_agent(concat!("BingWallpaperNow/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("Failed to create HTTP client")
});

/// 按需下载单个壁纸
///
/// 校验图片所属市场和图源后下载图片。
/// 如果文件已存在则直接返回成功。
///
/// # Arguments
/// * `file_path` - 壁纸文件路径（含日期、市场、图源标识）
/// * `wallpaper_dir` - 壁纸存储目录
/// * `app` - Tauri app handle
///
/// # Returns
/// `Ok(())` 如果下载成功或文件已存在，`Err` 如果下载失败
pub(crate) async fn download_wallpaper_if_needed(
    file_path: &Path,
    wallpaper_dir: &Path,
    app: &AppHandle,
) -> std::result::Result<(), String> {
    use crate::{AppState, bing_api, storage};

    let app_state = app.state::<AppState>();
    let mkt = crate::get_effective_mkt(&app_state).await;
    let (wallpaper, is_portrait) = storage::wallpaper_for_file(wallpaper_dir, file_path, &mkt)
        .await
        .map_err(|e| e.to_string())?;
    if file_path.is_symlink() {
        return Err("壁纸不能是符号链接".into());
    }
    if file_path.is_file() {
        return Ok(());
    }
    let end_date = &wallpaper.end_date;

    if wallpaper.urlbase.is_empty() {
        info!(
            target: "commands",
            "壁纸元数据缺少 urlbase，尝试从 API 获取: {}",
            end_date
        );
        return Err(
            "壁纸元数据缺少 urlbase 信息，无法下载。请等待下次更新或手动刷新。".to_string(),
        );
    }

    let resolution = if is_portrait { "1080x1920" } else { "UHD" };
    let image_url = bing_api::get_wallpaper_url(&wallpaper.urlbase, resolution);

    info!(
        target: "commands",
        "开始按需下载壁纸: {} -> {}",
        end_date,
        file_path.display()
    );

    match download_image(&image_url, file_path).await {
        Ok(()) => {
            info!(target: "commands", "成功按需下载壁纸: {}", file_path.display());
            if !is_portrait {
                let _ = app.emit(
                    "image-downloaded",
                    file_path.file_name().unwrap_or_default().to_string_lossy(),
                );
            }
            Ok(())
        }
        Err(e) => {
            error!(
                target: "commands",
                "按需下载壁纸失败 {}: {}",
                end_date,
                e
            );
            Err(format!("下载失败: {}", e))
        }
    }
}

/// 图片下载与手动修复共用同一目标路径锁。
pub(crate) fn download_lock(path: &Path) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    use std::collections::HashMap;
    use std::sync::{Arc, Weak};
    use tokio::sync::Mutex;

    type Locks = HashMap<std::path::PathBuf, Weak<Mutex<()>>>;
    static LOCKS: LazyLock<std::sync::Mutex<Locks>> = LazyLock::new(Default::default);
    let key = path
        .parent()
        .and_then(|p| p.canonicalize().ok())
        .zip(path.file_name())
        .map(|(dir, name)| dir.join(name))
        .unwrap_or_else(|| path.to_path_buf());
    let mut locks = LOCKS.lock().unwrap_or_else(|e| e.into_inner());
    locks.retain(|_, lock| lock.strong_count() > 0);
    if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
        return lock;
    }
    let lock = Arc::new(Mutex::new(()));
    locks.insert(key, Arc::downgrade(&lock));
    lock
}

/// 下载图片到指定路径（使用全局客户端）
///
/// # Arguments
/// * `url` - 图片 URL
/// * `save_path` - 保存路径
pub async fn download_image(url: &str, save_path: &Path) -> Result<()> {
    // 先创建目录，使首次下载与并发请求使用相同的规范化路径（包括 Windows 前缀）。
    if let Some(parent) = save_path.parent() {
        fs::create_dir_all(parent)
            .await
            .context("Failed to create parent directory")?;
    }

    // 同一张图可能同时被列表加载、通知和手动设置请求，按目标路径串行化写入。
    let lock = download_lock(save_path);
    let _guard = lock.lock().await;
    download_image_with_retry(url, save_path, 3).await
}

/// 带重试机制的图片下载
///
/// # Arguments
/// * `url` - 图片 URL
/// * `save_path` - 保存路径
/// * `max_retries` - 最大重试次数
async fn download_image_with_retry(url: &str, save_path: &Path, max_retries: usize) -> Result<()> {
    let mut attempts = 0;
    let mut last_error = None;

    while attempts < max_retries {
        match download_image_internal(url, save_path).await {
            Ok(_) => return Ok(()),
            Err(e) => {
                attempts += 1;
                last_error = Some(e);
                if attempts < max_retries {
                    // 改进的重试延迟策略：
                    // 前3次使用较短的固定间隔（5秒），适合处理临时网络波动
                    // 后续使用指数退避，最大延迟60秒，避免等待时间过长
                    let delay = if attempts <= 3 {
                        Duration::from_secs(5) // 前3次：5秒固定间隔
                    } else {
                        // 第4次开始：10, 20, 40, 60, 60, 60... 秒
                        let exponential = 10 * (1 << (attempts - 4));
                        Duration::from_secs(exponential.min(60)) // 最大60秒
                    };

                    log::warn!(
                        "图片下载失败(第 {}/{} 次): {}，{}秒后重试",
                        attempts,
                        max_retries,
                        last_error.as_ref().unwrap(),
                        delay.as_secs()
                    );
                    tokio::time::sleep(delay).await;
                } else {
                    log::error!(
                        "图片下载失败(第 {}/{} 次): {}，已达最大重试次数",
                        attempts,
                        max_retries,
                        last_error.as_ref().unwrap()
                    );
                }
            }
        }
    }

    Err(last_error
        .unwrap()
        .context(format!("Failed to download after {} attempts", max_retries)))
}

/// 内部下载实现（使用全局客户端和流式传输）
///
/// # Arguments
/// * `url` - 图片 URL
/// * `save_path` - 保存路径
async fn download_image_internal(url: &str, save_path: &Path) -> Result<()> {
    // 检查文件是否已存在
    if save_path.exists() {
        log::debug!("文件已存在，跳过下载: {}", save_path.display());
        return Ok(());
    }

    let temp = fetch_validated(url, save_path).await?;
    let target = save_path.to_owned();
    tokio::task::spawn_blocking(move || temp.persist_noclobber(target))
        .await?
        .context("Failed to save wallpaper")?;
    Ok(())
}

/// 下载到同目录的独占临时文件，验证后由调用方决定是否提交。
pub(crate) async fn fetch_validated(url: &str, save_path: &Path) -> Result<tempfile::TempPath> {
    // 使用全局客户端发起请求，提供更详细的错误信息
    let mut response = HTTP_CLIENT.get(url).send().await.map_err(|e| {
        // 提供更详细的错误信息，帮助诊断问题
        let error_msg = if e.is_connect() {
            format!("Connection failed: {}", e)
        } else if e.is_timeout() {
            format!("Request timeout: {}", e)
        } else if e.is_builder() {
            format!("Request build error: {}", e)
        } else if let Some(url_err) = e.url() {
            format!("URL error for {}: {}", url_err, e)
        } else {
            format!("Network error: {}", e)
        };
        anyhow::Error::new(e).context(error_msg)
    })?;

    if !response.status().is_success() {
        anyhow::bail!("Failed to download image: HTTP {}", response.status());
    }

    let content_length = response.content_length();

    // 每次尝试独占一个临时文件。读写失败、超时或任务被取消时由 TempPath 清理。
    let folder = save_path.parent().unwrap_or(Path::new(".")).to_owned();
    let temp = tokio::task::spawn_blocking(move || {
        tempfile::Builder::new()
            .prefix(".bwn-")
            .suffix(".tmp")
            .tempfile_in(folder)
    })
    .await?
    .context("Failed to create temporary file")?;
    let (file, temp_path) = temp.into_parts();
    let mut file = fs::File::from_std(file);
    while let Some(chunk) = response.chunk().await.context("Failed to read chunk")? {
        file.write_all(&chunk)
            .await
            .context("Failed to write chunk")?;
    }
    file.flush().await?;
    file.sync_all().await.context("Failed to sync file")?;
    if let Some(expected) = content_length {
        let actual = file.metadata().await?.len();
        anyhow::ensure!(
            actual == expected,
            "文件大小不匹配: 期望={expected}, 实际={actual}"
        );
    }
    drop(file);

    tokio::task::spawn_blocking(move || -> Result<tempfile::TempPath> {
        anyhow::ensure!(
            crate::storage::valid_replacement(&temp_path).context("无效的图片文件")?,
            "无效的图片文件"
        );
        Ok(temp_path)
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_http::{jpeg, serve_once};
    use std::time::SystemTime;

    #[test]
    fn test_jpeg_wallpaper_dimensions_with_minimal_codecs() {
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::RgbImage::new(16, 9)
            .write_to(&mut bytes, image::ImageFormat::Jpeg)
            .unwrap();
        bytes.set_position(0);
        // Downloads use a temporary filename, so detection must use the header.
        let reader = image::ImageReader::new(bytes)
            .with_guessed_format()
            .unwrap();
        assert_eq!(reader.format(), Some(image::ImageFormat::Jpeg));
        assert_eq!(reader.into_dimensions().unwrap(), (16, 9));
    }

    #[test]
    fn test_all_bundled_tray_pngs_decode_with_minimal_codecs() {
        for bytes in [
            include_bytes!("../icons/tray-icon-macos@2x.png").as_slice(),
            include_bytes!("../icons/tray-icon-windows-light.png").as_slice(),
            include_bytes!("../icons/tray-icon-windows-dark.png").as_slice(),
        ] {
            let icon = image::load_from_memory(bytes).unwrap().into_rgba8();
            assert!(icon.width() > 0 && icon.height() > 0);
        }
    }

    #[tokio::test]
    #[ignore = "Real Bing image download. Run with BING_TEST=1 cargo test -- --ignored"]
    async fn test_download_image_creates_file() {
        if std::env::var("BING_TEST").ok().as_deref() != Some("1") {
            return;
        }
        let archive = crate::bing_api::fetch_bing_images(1, 0, "zh-CN")
            .await
            .expect("fetch today's Bing image");
        let image = archive.images.first().expect("Bing returned no images");
        let url = crate::bing_api::get_wallpaper_url(&image.urlbase, "UHD");
        let unique = SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp_dir = std::env::temp_dir().join(format!("bw_download_{unique}"));
        fs::create_dir_all(&temp_dir).await.unwrap();

        let save_path = temp_dir.join("test.jpg");

        download_image(&url, &save_path)
            .await
            .expect("download Bing wallpaper");
        assert!(save_path.is_file());
        // 即使不再提供有效网络地址，第二次请求也应直接使用缓存。
        download_image("invalid-url", &save_path)
            .await
            .expect("reuse cached wallpaper");

        // 清理
        let _ = fs::remove_dir_all(&temp_dir).await;
    }

    #[tokio::test]
    async fn concurrent_downloads_and_later_reads_use_one_http_request() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("new-library").join("wallpaper.jpg");
        let body = jpeg(80);
        let (origin, request) = serve_once("200 OK", &body, None).await;
        let url = format!("{origin}/wallpaper.jpg");

        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::try_join!(download_image(&url, &path), download_image(&url, &path)).unwrap();
            download_image(&url, &path).await.unwrap();
        })
        .await
        .unwrap();
        assert_eq!(request.await.unwrap(), "GET /wallpaper.jpg HTTP/1.1\r\n");
        assert_eq!(fs::read(path).await.unwrap(), body);
    }

    #[tokio::test]
    async fn failed_transfers_leave_no_partial_files_and_can_be_retried() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("today.jpg");
        let unrelated = dir.path().join("today.tmp");
        fs::write(&unrelated, b"keep").await.unwrap();
        let body = jpeg(120);
        for (status, bytes, len, expected) in [
            ("503 Service Unavailable", &b"offline"[..], None, "HTTP 503"),
            (
                "200 OK",
                &body[..64],
                Some(body.len()),
                "Failed to read chunk",
            ),
            // 正确的长度和 JPEG 文件头也不保证传输的是完整的图片。
            ("200 OK", &body[..body.len() - 2], None, "无效的图片文件"),
            ("200 OK", &b"not an image"[..], None, "无效的图片文件"),
        ] {
            let (url, request) = serve_once(status, bytes, len).await;
            let error = download_image_internal(&url, &path).await.unwrap_err();
            assert!(error.to_string().contains(expected), "{error:?}");
            request.await.unwrap();
            assert!(!path.exists());
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
            assert_eq!(fs::read(&unrelated).await.unwrap(), b"keep");
        }
        let (url, request) = serve_once("200 OK", &body, None).await;
        download_image(&url, &path).await.unwrap();
        request.await.unwrap();
        assert_eq!(fs::read(path).await.unwrap(), body);
        assert_eq!(fs::read(&unrelated).await.unwrap(), b"keep");
    }

    #[tokio::test]
    async fn failed_directory_creation_does_not_overwrite_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file");
        fs::write(&file, b"keep").await.unwrap();
        let error = download_image("invalid-url", &file.join("photo.jpg"))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("create parent directory"));
        assert_eq!(fs::read(file).await.unwrap(), b"keep");
    }

    #[tokio::test]
    async fn test_download_skips_existing_file() {
        let unique = SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp_dir = std::env::temp_dir().join(format!("bw_existing_{unique}"));
        fs::create_dir_all(&temp_dir).await.unwrap();

        let save_path = temp_dir.join("existing.jpg");

        // 创建一个已存在的文件
        fs::write(&save_path, b"existing content").await.unwrap();
        let original_content = fs::read(&save_path).await.unwrap();

        // 尝试下载到已存在的文件
        let url = "https://example.com/test.jpg";
        let result = download_image(url, &save_path).await;

        // 应该成功（跳过下载）
        assert!(result.is_ok());

        // 文件内容应该保持不变
        let current_content = fs::read(&save_path).await.unwrap();
        assert_eq!(original_content, current_content);

        // 清理
        let _ = fs::remove_dir_all(&temp_dir).await;
    }

    #[tokio::test]
    async fn concurrent_writes_to_one_image_share_a_lock() {
        let dir = std::env::temp_dir();
        let first = download_lock(&dir.join("test.jpg"));
        let alias = download_lock(&dir.join(".").join("test.jpg"));
        let other = download_lock(&dir.join("other.jpg"));
        let held = first.lock().await;
        assert!(alias.try_lock().is_err());
        assert!(other.try_lock().is_ok());
        drop(held);
        assert!(alias.try_lock().is_ok());
    }

    #[tokio::test]
    async fn test_http_client_reuse() {
        use tokio::io::{AsyncBufReadExt, BufReader};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/test.jpg", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            // Accept exactly one connection: all three requests must reuse it.
            let (stream, _) = listener.accept().await.unwrap();
            let mut stream = BufReader::new(stream);
            for _ in 0..3 {
                let mut request = String::new();
                loop {
                    let mut line = String::new();
                    assert!(stream.read_line(&mut line).await.unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                    request.push_str(&line);
                }
                assert!(request.starts_with("GET /test.jpg HTTP/1.1\r\n"));
                stream
                    .get_mut()
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                    .await
                    .unwrap();
            }
        });

        // Exercise the production client and consume each body to release the
        // connection back to its pool. No external DNS or server is involved.
        for _ in 0..3 {
            let response = HTTP_CLIENT
                .get(&url)
                .timeout(Duration::from_secs(5))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::OK);
            assert_eq!(response.text().await.unwrap(), "ok");
        }
        tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .unwrap()
            .unwrap();
    }
}
