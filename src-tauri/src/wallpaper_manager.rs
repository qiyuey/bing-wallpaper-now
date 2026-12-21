#[cfg(windows)]
use anyhow::Context;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter};

#[cfg(target_os = "windows")]
use log::{info, warn};
#[cfg(target_os = "macos")]
use log::{info, warn};
#[cfg(target_os = "macos")]
use std::collections::HashSet;
#[cfg(target_os = "macos")]
use std::sync::Mutex;

#[cfg(target_os = "macos")]
use objc2::rc::Retained;
#[cfg(target_os = "macos")]
use objc2::runtime::AnyObject;
#[cfg(target_os = "macos")]
use objc2::{AnyThread, DefinedClass, define_class, msg_send, sel};
#[cfg(target_os = "macos")]
use objc2_app_kit::{NSScreen, NSWorkspace};
#[cfg(target_os = "macos")]
use objc2_foundation::{MainThreadMarker, NSDictionary, NSString, NSURL};

#[cfg(target_os = "macos")]
use std::sync::LazyLock;

#[cfg(windows)]
use std::iter;
#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;
#[cfg(windows)]
use windows_sys::Win32::UI::WindowsAndMessaging::{
    SPI_GETDESKWALLPAPER, SPI_SETDESKWALLPAPER, SPIF_SENDCHANGE, SPIF_UPDATEINIFILE,
    SystemParametersInfoW,
};

/// 仅在系统确认设置成功后更新，切换 Space 时使用最后一次成功的壁纸。
#[cfg(target_os = "macos")]
static EXPECTED_WALLPAPER: Mutex<Option<ExpectedWallpaper>> = Mutex::new(None);

/// 两个方向可能分别复用不同市场的文件名，不能从横图路径猜测竖图。
#[cfg(target_os = "macos")]
#[derive(Clone)]
struct ExpectedWallpaper {
    landscape: PathBuf,
    portrait: Option<PathBuf>,
}

#[cfg(target_os = "macos")]
impl ExpectedWallpaper {
    fn remap(&mut self, replacements: &[(PathBuf, PathBuf)]) {
        for path in std::iter::once(&mut self.landscape).chain(&mut self.portrait) {
            if let Some(new) = replacement_path(path, replacements) {
                *path = new.to_owned();
            }
        }
    }
}

/// 即使调度器异常，也不允许在后台线程执行 AppKit 操作。
#[cfg(target_os = "macos")]
fn with_appkit<T>(task: impl FnOnce(MainThreadMarker) -> Result<T>) -> Result<T> {
    let mtm =
        MainThreadMarker::new().ok_or_else(|| anyhow::anyhow!("AppKit 操作未在主线程执行"))?;
    task(mtm)
}

/// 在 AppKit 主线程内创建标记，跨线程只传递 Rust 数据和系统调用结果。
#[cfg(target_os = "macos")]
async fn on_main_thread<T: Send + 'static>(
    app: &AppHandle,
    task: impl FnOnce(MainThreadMarker) -> Result<T> + Send + 'static,
) -> Result<T> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(with_appkit(task));
    })?;
    rx.await?
}

/// 记录"竖屏壁纸缺失，已 fallback 到横屏壁纸"的提示去重状态：
/// 每次切换横屏壁纸时清空已通知集合，同一张壁纸下每个屏幕索引最多通知一次。
#[cfg(target_os = "macos")]
#[derive(Default)]
struct PortraitFallbackNoticeState {
    landscape: Option<PathBuf>,
    notified_screens: HashSet<usize>,
}

/// 全局 fallback 提示去重状态。
#[cfg(target_os = "macos")]
static PORTRAIT_FALLBACK_NOTICE: LazyLock<Mutex<PortraitFallbackNoticeState>> =
    LazyLock::new(|| Mutex::new(PortraitFallbackNoticeState::default()));

/// 获取 Windows 当前桌面壁纸路径。
#[cfg(windows)]
fn get_current_wallpaper_windows() -> Result<String> {
    let mut buffer = [0u16; 260];
    let successful = unsafe {
        SystemParametersInfoW(
            SPI_GETDESKWALLPAPER,
            buffer.len() as u32,
            buffer.as_mut_ptr().cast(),
            0,
        ) == 1
    };

    if !successful {
        return Err(std::io::Error::last_os_error()).context("Failed to get current wallpaper");
    }

    let len = buffer
        .iter()
        .position(|&ch| ch == 0)
        .context("Windows 返回了截断的桌面壁纸路径")?;
    Ok(String::from_utf16(&buffer[..len])?)
}

/// 获取系统当前桌面壁纸路径。
///
/// Windows 返回当前桌面壁纸文件；macOS 返回第一个显示器的当前桌面图片。
/// 如果系统没有返回可用文件路径，则返回 `None`。
pub async fn get_current_wallpaper_path(app: &AppHandle) -> Result<Option<PathBuf>> {
    #[cfg(all(debug_assertions, feature = "native-e2e"))]
    if crate::native_e2e::enabled(app.config()) {
        return Ok(None);
    }
    #[cfg(windows)]
    {
        let _ = app;
        let current_wallpaper =
            tokio::task::spawn_blocking(get_current_wallpaper_windows).await??;
        if current_wallpaper.trim().is_empty() {
            return Ok(None);
        }

        let path = PathBuf::from(current_wallpaper);
        if !path.exists() {
            return Ok(None);
        }

        Ok(Some(path.canonicalize().unwrap_or(path)))
    }

    #[cfg(target_os = "macos")]
    {
        on_main_thread(app, |mtm| {
            Ok(NSScreen::screens(mtm)
                .firstObject()
                .and_then(|screen| desktop_image_path(&screen))
                .filter(|path| path.exists()))
        })
        .await
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    {
        Ok(None)
    }
}

/// 规范化 Windows 路径用于比较，避免大小写和分隔符差异导致重复设置。
#[cfg(windows)]
fn normalize_windows_path(path: &Path) -> String {
    let canonical = path
        .canonicalize()
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .replace('/', "\\");
    canonical.to_lowercase()
}

/// 使用 Win32 API 设置 Windows 桌面壁纸。
#[cfg(windows)]
fn set_wallpaper_windows(image_path: &Path) -> Result<()> {
    let current_wallpaper = get_current_wallpaper_windows().unwrap_or_else(|e| {
        warn!(target: "wallpaper", "读取当前 Windows 壁纸失败，将继续设置新壁纸: {e}");
        String::new()
    });

    let current_normalized = normalize_windows_path(Path::new(&current_wallpaper));
    let target_normalized = normalize_windows_path(image_path);

    if !current_wallpaper.is_empty() && current_normalized == target_normalized {
        info!(target: "wallpaper", "壁纸已设置为 {:?}，跳过设置", image_path);
        return Ok(());
    }

    info!(target: "wallpaper", "设置 Windows 壁纸为 {:?} (current: {:?})",
        image_path, current_wallpaper
    );
    write_windows_wallpaper(image_path)
}

#[cfg(windows)]
fn write_windows_wallpaper(image_path: &Path) -> Result<()> {
    let wide_path = image_path
        .as_os_str()
        .encode_wide()
        .chain(iter::once(0))
        .collect::<Vec<u16>>();

    let successful = unsafe {
        SystemParametersInfoW(
            SPI_SETDESKWALLPAPER,
            0,
            wide_path.as_ptr() as *mut std::ffi::c_void,
            SPIF_UPDATEINIFILE | SPIF_SENDCHANGE,
        ) == 1
    };

    if successful {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error()).context("设置 Windows 壁纸失败")
    }
}

/// 常规自动应用可跳过内容相同的硬链接。清理旧名时必须单独按路径名确认。
#[cfg(target_os = "macos")]
fn is_current_image(current: Option<&Path>, target: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Some(current) = current else {
        return false;
    };
    if current == target {
        return true;
    }
    match (current.metadata(), target.metadata()) {
        (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
        _ => false,
    }
}

/// 读取并规范化当前屏幕的桌面图片路径。
#[cfg(target_os = "macos")]
fn desktop_image_path(screen: &NSScreen) -> Option<PathBuf> {
    let url = NSWorkspace::sharedWorkspace().desktopImageURLForScreen(screen)?;
    let path = PathBuf::from(url.path()?.to_string());
    Some(path.canonicalize().unwrap_or(path))
}

/// 清理旧文件前必须能读取所有活动显示器，不能用历史缓存推断系统正在使用的路径。
async fn active_wallpaper_paths(app: &AppHandle) -> Result<Vec<PathBuf>> {
    #[cfg(all(debug_assertions, feature = "native-e2e"))]
    if crate::native_e2e::enabled(app.config()) {
        return Ok(Vec::new());
    }
    #[cfg(target_os = "macos")]
    {
        on_main_thread(app, |mtm| {
            let screens = NSScreen::screens(mtm);
            anyhow::ensure!(!screens.is_empty(), "无法获取活动显示器");
            (0..screens.len())
                .map(|i| {
                    let path = desktop_image_path(&screens.objectAtIndex(i))
                        .ok_or_else(|| anyhow::anyhow!("无法读取屏幕 {i} 的壁纸路径"))?;
                    Ok(path.canonicalize()?)
                })
                .collect()
        })
        .await
    }
    #[cfg(windows)]
    {
        let path = get_current_wallpaper_path(app)
            .await?
            .context("无法读取 Windows 桌面壁纸路径")?;
        Ok(vec![path.canonicalize()?])
    }
}

/// 比较实际路径名。硬链接的 inode 相同也必须切换，否则删除旧名后桌面引用会失效。
fn same_path(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        a.as_os_str().eq_ignore_ascii_case(b.as_os_str())
    }
    #[cfg(target_os = "macos")]
    {
        a == b
    }
}

fn replacement_path<'a>(path: &Path, pairs: &'a [(PathBuf, PathBuf)]) -> Option<&'a Path> {
    pairs
        .iter()
        .find(|(old, _)| same_path(old, path))
        .map(|(_, new)| new.as_path())
}

fn paths_match(actual: &[PathBuf], expected: &[PathBuf]) -> bool {
    !actual.is_empty()
        && actual.len() == expected.len()
        && actual.iter().zip(expected).all(|(a, b)| same_path(a, b))
}

/// 只更新仍显示旧文件的屏幕，保留原显示选项，不把其他屏幕改成同一张图。
#[cfg(target_os = "macos")]
async fn switch_active_paths(
    app: &AppHandle,
    before: Vec<PathBuf>,
    targets: Vec<PathBuf>,
) -> Result<()> {
    on_main_thread(app, move |mtm| {
        let screens = NSScreen::screens(mtm);
        anyhow::ensure!(screens.len() == before.len(), "切换壁纸期间显示器数量改变");
        let workspace = NSWorkspace::sharedWorkspace();
        for (index, (old, new)) in before.iter().zip(&targets).enumerate() {
            if same_path(old, new) {
                continue;
            }
            let screen = screens.objectAtIndex(index);
            anyhow::ensure!(
                desktop_image_path(&screen)
                    .as_ref()
                    .is_some_and(|p| same_path(p, old)),
                "屏幕 {index} 的壁纸已改变"
            );
            let path = new
                .to_str()
                .ok_or_else(|| anyhow::anyhow!("无效的目标文件名"))?;
            let url = NSURL::fileURLWithPath(&NSString::from_str(path));
            let options = workspace
                .desktopImageOptionsForScreen(&screen)
                .unwrap_or_default();
            // SAFETY: 在主线程上使用当前屏幕及其原始 AppKit 选项。
            unsafe {
                workspace.setDesktopImageURL_forScreen_options_error(&url, &screen, &options)
            }
            .map_err(|e| anyhow::anyhow!("屏幕 {index}: {}", e.localizedDescription()))?;
        }
        Ok(())
    })
    .await
}

#[cfg(windows)]
async fn switch_active_paths(
    app: &AppHandle,
    before: Vec<PathBuf>,
    targets: Vec<PathBuf>,
) -> Result<()> {
    anyhow::ensure!(
        paths_match(&active_wallpaper_paths(app).await?, &before),
        "Windows 桌面壁纸已改变"
    );
    tokio::task::spawn_blocking(move || write_windows_wallpaper(&targets[0])).await?
}

/// 将系统使用的旧名切换为等价的新文件，返回清理必须避开的路径。
/// 调用者在整个迁移和清理期间持有 wallpaper_apply_lock。读取或切换失败时应跳过清理。
pub(crate) async fn migrate_wallpaper_paths(
    app: &AppHandle,
    directory: &Path,
    replacements: &[(PathBuf, PathBuf)],
) -> Result<Vec<PathBuf>> {
    if replacements.is_empty() {
        return Ok(Vec::new());
    }
    let directory = directory.canonicalize()?;
    let before = active_wallpaper_paths(app).await?;
    #[cfg(target_os = "macos")]
    let expected = EXPECTED_WALLPAPER
        .lock()
        .map_err(|_| anyhow::anyhow!("无法读取 Space 壁纸状态"))?
        .iter()
        .flat_map(|wp| std::iter::once(&wp.landscape).chain(&wp.portrait))
        .cloned()
        .collect::<Vec<_>>();
    #[cfg(windows)]
    let expected = Vec::<PathBuf>::new();
    let candidates: Vec<_> = replacements
        .iter()
        .filter(|(old, new)| {
            old.parent() == Some(directory.as_path())
                && new.parent() == Some(directory.as_path())
                && before.iter().chain(&expected).any(|p| same_path(old, p))
        })
        .cloned()
        .collect();
    if candidates.is_empty() {
        return Ok(before);
    }
    // 仅复查正在使用的候选图片，文件内容比较不得阻塞 AppKit。
    let checked = tokio::task::spawn_blocking(move || -> Result<_> {
        for (old, new) in &candidates {
            anyhow::ensure!(
                crate::storage::identical_images(old, new)?,
                "壁纸迁移期间图片内容发生变化"
            );
        }
        Ok(candidates)
    })
    .await??;
    let actual = switch_and_verify_paths(
        before,
        &checked,
        |paths, targets| switch_active_paths(app, paths, targets),
        || active_wallpaper_paths(app),
    )
    .await?;
    #[cfg(target_os = "macos")]
    {
        let mut expected = EXPECTED_WALLPAPER
            .lock()
            .map_err(|_| anyhow::anyhow!("无法更新 Space 壁纸状态"))?;
        if let Some(paths) = expected.as_mut() {
            paths.remap(&checked);
        }
    }
    Ok(actual)
}

async fn switch_and_verify_paths<S, R>(
    before: Vec<PathBuf>,
    checked: &[(PathBuf, PathBuf)],
    switch: impl FnOnce(Vec<PathBuf>, Vec<PathBuf>) -> S,
    mut read: impl FnMut() -> R,
) -> Result<Vec<PathBuf>>
where
    S: Future<Output = Result<()>> + Send,
    R: Future<Output = Result<Vec<PathBuf>>> + Send,
{
    anyhow::ensure!(!before.is_empty(), "无法获取活动显示器");
    let targets: Vec<_> = before
        .iter()
        .map(|path| replacement_path(path, checked).unwrap_or(path).to_owned())
        .collect();
    if !paths_match(&before, &targets) {
        switch(before, targets.clone()).await?;
    }
    // AppKit 设置成功后可能短暂返回旧 URL。等待时让出主线程，未确认前绝不删除旧名。
    for delay in [0, 80, 160, 320, 640] {
        if delay != 0 {
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        }
        let actual = read().await?;
        if paths_match(&actual, &targets) {
            return Ok(actual);
        }
    }
    anyhow::bail!("系统尚未确认新壁纸路径，保留旧文件")
}

#[cfg(target_os = "macos")]
use objc2_foundation::NSObject;

#[cfg(target_os = "macos")]
define_class!(
    #[unsafe(super(NSObject))]
    #[name = "WallpaperObserver"]
    #[ivars = AppHandle]
    struct WallpaperObserver;

    impl WallpaperObserver {
        #[unsafe(method(onSpaceChanged:))]
        fn on_space_changed(&self, _notification: &AnyObject) {
            // 通知可能来自其他线程。到主线程执行时再读取最新壁纸，避免覆盖用户的新选择。
            if let Err(e) = self.ivars().run_on_main_thread(|| {
                let expected = EXPECTED_WALLPAPER.lock().ok().and_then(|p| p.clone());
                if let Some(paths) = expected
                    && let Err(e) = with_appkit(|mtm| set_wallpaper_macos(mtm, &paths.landscape, paths.portrait.as_deref()))
                {
                    warn!(target: "wallpaper", "切换 Space 后恢复壁纸失败: {e}");
                }
            }) {
                warn!(target: "wallpaper", "无法调度 Space 切换回调: {e}");
            }
        }
    }
);

/// 在启动时注册一次 Space 切换通知。
#[cfg(target_os = "macos")]
pub fn initialize_observer(app: &AppHandle) {
    let center = NSWorkspace::sharedWorkspace().notificationCenter();
    let observer = WallpaperObserver::alloc().set_ivars(app.clone());
    // SAFETY: NSObject 的 init 返回已初始化的自身实例。
    let observer: Retained<WallpaperObserver> = unsafe { msg_send![super(observer), init] };
    let name = NSString::from_str("NSWorkspaceActiveSpaceDidChangeNotification");
    // SAFETY: 观察者实现了单参数 onSpaceChanged: 方法，且在进程生命周期内有效。
    unsafe {
        center.addObserver_selector_name_object(
            &observer,
            sel!(onSpaceChanged:),
            Some(&name),
            None,
        );
    }
    std::mem::forget(observer);
}

/// Windows 不需要监听 macOS Space 切换通知。
#[cfg(target_os = "windows")]
pub fn initialize_observer(_app: &AppHandle) {}

/// 在系统设置成功后才发布新路径。查询命令使用同一把锁，避免旧值覆盖新结果。
async fn apply_and_publish(
    cache: &tokio::sync::Mutex<Option<PathBuf>>,
    path: &Path,
    apply: impl Future<Output = Result<()>>,
    publish: impl FnOnce(&Path),
) -> Result<()> {
    let mut current = cache.lock().await;
    apply.await?;
    *current = Some(path.to_path_buf());
    publish(path);
    Ok(())
}

/// 等待系统应用壁纸，成功后同步当前壁纸和前端事件。
pub(crate) async fn set_wallpaper(
    app: &AppHandle,
    state: &crate::AppState,
    image_path: &Path,
    portrait_image_path: Option<&Path>,
) -> Result<()> {
    #[cfg(all(debug_assertions, feature = "native-e2e"))]
    anyhow::ensure!(
        !crate::native_e2e::enabled(app.config()),
        "native E2E cannot change the desktop"
    );
    if !image_path.is_file() {
        anyhow::bail!("Wallpaper image does not exist: {:?}", image_path);
    }
    let path = image_path.to_path_buf();
    #[cfg(target_os = "macos")]
    let apply = {
        let portrait = portrait_image_path.map(Path::to_path_buf);
        on_main_thread(app, move |mtm| {
            set_wallpaper_macos(mtm, &path, portrait.as_deref())
        })
    };
    #[cfg(windows)]
    let apply = async move {
        let _ = portrait_image_path;
        tokio::task::spawn_blocking(move || set_wallpaper_windows(&path)).await?
    };
    apply_and_publish(&state.current_wallpaper_path, image_path, apply, |path| {
        if let Err(e) = app.emit("current-wallpaper-changed", path.to_string_lossy()) {
            warn!(target: "wallpaper", "通知前端当前壁纸变更失败: {e}");
        }
    })
    .await
}

/// 对同一批 NSScreen 实例读取方向并应用，避免多次枚举时屏幕索引发生变化。
#[cfg(target_os = "macos")]
fn set_wallpaper_macos(
    mtm: MainThreadMarker,
    image_path: &Path,
    portrait_path: Option<&Path>,
) -> Result<()> {
    let screens = NSScreen::screens(mtm);
    anyhow::ensure!(!screens.is_empty(), "No screens found");
    let landscape = image_path.canonicalize()?;
    let portrait = portrait_path.and_then(|path| path.canonicalize().ok());
    if let Ok(mut state) = PORTRAIT_FALLBACK_NOTICE.lock()
        && state.landscape.as_deref() != Some(landscape.as_path())
    {
        state.landscape = Some(landscape.clone());
        state.notified_screens.clear();
    }

    let workspace = NSWorkspace::sharedWorkspace();
    let options = NSDictionary::new();
    let mut errors = Vec::new();
    for index in 0..screens.len() {
        let screen = screens.objectAtIndex(index);
        let orientation = screen_orientation(&screen, index);
        let target = expected_path_for_screen(&orientation, &landscape, portrait.as_deref());
        if is_current_image(desktop_image_path(&screen).as_deref(), target) {
            continue;
        }
        if orientation.is_portrait
            && portrait.is_none()
            && should_emit_portrait_fallback_notice(index)
        {
            info!(target: "wallpaper", "屏幕 {index} 是竖屏，但竖屏壁纸不存在，将使用横屏壁纸");
        }
        let path_str = target
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("Invalid path encoding"))?;
        let url = NSURL::fileURLWithPath(&NSString::from_str(path_str));
        // AppKit 成功返回后，desktopImageURL 仍可能短暂返回旧值。以设置 API
        // 的 Result 为准，切换 Space 时会重新读取系统路径。
        // SAFETY: 在主线程使用有效 NSScreen，空选项字典不包含任何类型不匹配的值。
        if let Err(error) =
            unsafe { workspace.setDesktopImageURL_forScreen_options_error(&url, &screen, &options) }
        {
            errors.push(format!("屏幕 {index}: {}", error.localizedDescription()));
        }
    }
    anyhow::ensure!(errors.is_empty(), "{}", errors.join("；"));
    if let Ok(mut expected) = EXPECTED_WALLPAPER.lock() {
        *expected = Some(ExpectedWallpaper {
            landscape,
            portrait,
        });
    }
    Ok(())
}

/// 屏幕方向信息
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScreenOrientation {
    /// 屏幕索引
    pub screen_index: usize,
    /// 是否为竖屏（高度 > 宽度）
    pub is_portrait: bool,
    /// 屏幕宽度（像素）
    pub width: f64,
    /// 屏幕高度（像素）
    pub height: f64,
}

#[cfg(target_os = "macos")]
fn screen_orientation(screen: &NSScreen, screen_index: usize) -> ScreenOrientation {
    let size = screen.frame().size;
    ScreenOrientation {
        screen_index,
        is_portrait: size.height > size.width,
        width: size.width,
        height: size.height,
    }
}

/// 在主线程读取所有屏幕的方向信息。
#[cfg(target_os = "macos")]
pub async fn get_screen_orientations(app: &AppHandle) -> Result<Vec<ScreenOrientation>> {
    on_main_thread(app, |mtm| {
        let screens = NSScreen::screens(mtm);
        Ok((0..screens.len())
            .map(|i| screen_orientation(&screens.objectAtIndex(i), i))
            .collect())
    })
    .await
}

/// Windows 当前使用单一桌面壁纸。
#[cfg(target_os = "windows")]
pub async fn get_screen_orientations(_app: &AppHandle) -> Result<Vec<ScreenOrientation>> {
    Ok(Vec::new())
}

/// 根据屏幕方向计算"该屏幕期望显示的壁纸路径"。
///
/// - 横屏屏幕 → 横屏壁纸 (`landscape`)
/// - 竖屏屏幕：优先竖屏壁纸 (`portrait`)；若 `portrait = None` 则 fallback 到横屏壁纸
///
/// 抽出为纯函数以便：
/// 1. 在"是否需要重新设置"和"是否设置成功"两处校验之间共享同一份 fallback 语义；
/// 2. 单元测试覆盖 fallback 逻辑。
#[cfg(target_os = "macos")]
fn expected_path_for_screen<'a>(
    screen: &ScreenOrientation,
    landscape: &'a Path,
    portrait: Option<&'a Path>,
) -> &'a Path {
    if screen.is_portrait {
        portrait.unwrap_or(landscape)
    } else {
        landscape
    }
}

/// 判断"竖屏 fallback 提示"是否应当输出（用于降噪）。
///
/// 同一张横屏壁纸下，每个屏幕索引最多触发一次。返回 true 表示本次需要打印。
#[cfg(target_os = "macos")]
fn should_emit_portrait_fallback_notice(screen_index: usize) -> bool {
    if let Ok(mut state) = PORTRAIT_FALLBACK_NOTICE.lock() {
        return state.notified_screens.insert(screen_index);
    }
    // 锁中毒等异常：保守起见允许输出
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::ready;

    #[tokio::test(start_paused = true)]
    async fn migration_waits_for_every_active_screen_to_report_new_paths() {
        let before = vec!["old.jpg".into(), "other.jpg".into(), "oldr.jpg".into()];
        let targets: Vec<PathBuf> = vec!["new.jpg".into(), "other.jpg".into(), "newr.jpg".into()];
        let replacements = [
            ("old.jpg".into(), "new.jpg".into()),
            ("oldr.jpg".into(), "newr.jpg".into()),
        ];
        let mut reads = 0;
        let actual = switch_and_verify_paths(
            before.clone(),
            &replacements,
            |old, new| {
                assert_eq!(old, before);
                assert_eq!(new, targets);
                ready(Ok(()))
            },
            || {
                reads += 1;
                let mut result = targets.clone();
                if reads == 1 {
                    result[2] = before[2].clone();
                }
                ready(Ok(result))
            },
        )
        .await
        .unwrap();
        assert_eq!(actual, targets);
        assert_eq!(reads, 2);
    }

    #[tokio::test(start_paused = true)]
    async fn failed_switch_or_unconfirmed_readback_prevents_cleanup() {
        let before = vec![PathBuf::from("old.jpg")];
        let replacements = [("old.jpg".into(), "new.jpg".into())];
        assert!(
            switch_and_verify_paths(
                before.clone(),
                &replacements,
                |_, _| async { anyhow::bail!("write failed") },
                || async { panic!("must stop after failed switch") }
            )
            .await
            .is_err()
        );
        for readback in [before.clone(), Vec::new(), vec!["unexpected.jpg".into()]] {
            assert!(
                switch_and_verify_paths(
                    before.clone(),
                    &replacements,
                    |_, _| ready(Ok(())),
                    || ready(Ok(readback.clone()))
                )
                .await
                .is_err()
            );
        }
        assert!(
            switch_and_verify_paths(
                before,
                &replacements,
                |_, _| ready(Ok(())),
                || async { anyhow::bail!("read failed") }
            )
            .await
            .is_err()
        );
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn hard_link_migration_changes_the_path_once_even_with_equal_inodes() {
        let directory = tempfile::tempdir().unwrap();
        let old = directory.path().join("20261221.jpg");
        let new = directory.path().join("20261221_zh-CN_f05f01b4b0c1345f.jpg");
        std::fs::write(&old, b"test").unwrap();
        std::fs::hard_link(&old, &new).unwrap();
        let replacements = [(old.clone(), new.clone())];
        let mut switched = false;
        let result = switch_and_verify_paths(
            vec![old],
            &replacements,
            |_, _| {
                switched = true;
                ready(Ok(()))
            },
            || ready(Ok(vec![new.clone()])),
        )
        .await
        .unwrap();
        assert!(switched);
        switch_and_verify_paths(
            result,
            &replacements,
            |_, _| async { panic!("should not reapply an already migrated wallpaper") },
            || ready(Ok(vec![new.clone()])),
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn failed_apply_keeps_the_previous_wallpaper_and_emits_nothing() {
        let old = PathBuf::from("old.jpg");
        let cache = tokio::sync::Mutex::new(Some(old.clone()));
        let result = apply_and_publish(
            &cache,
            Path::new("new.jpg"),
            async { anyhow::bail!("system rejected wallpaper") },
            |_| panic!("failed apply must not emit a change"),
        )
        .await;
        assert_eq!(result.unwrap_err().to_string(), "system rejected wallpaper");
        assert_eq!(*cache.lock().await, Some(old));
    }

    #[tokio::test]
    async fn apply_waits_for_the_system_before_publishing() {
        let cache = tokio::sync::Mutex::new(None);
        let target = Path::new("new.jpg");
        let (tx, rx) = tokio::sync::oneshot::channel();
        let mut published = Vec::new();
        let apply = apply_and_publish(
            &cache,
            target,
            async {
                rx.await?;
                Ok(())
            },
            |path| published.push(path.to_path_buf()),
        );
        let confirm = async {
            // join! 先轮询 apply，确认系统操作尚未返回。
            assert!(cache.try_lock().is_err());
            tx.send(()).unwrap();
        };
        let (result, ()) = tokio::join!(biased; apply, confirm);
        result.unwrap();
        assert_eq!(published, [target.to_path_buf()]);
        assert_eq!(cache.lock().await.as_deref(), Some(target));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn migrated_hard_link_matches_system_wallpaper_but_other_market_does_not() {
        let folder = std::env::temp_dir().join(format!("bwn-hardlink-{}", std::process::id()));
        std::fs::create_dir(&folder).unwrap();
        let old = folder.join("20261221.jpg");
        let new = folder.join("20261221_zh-CN_f05f01b4b0c1345f.jpg");
        let other = folder.join("20261221_en-US_1234567890abcdef.jpg");
        std::fs::write(&old, b"wallpaper").unwrap();
        std::fs::hard_link(&old, &new).unwrap();
        std::fs::write(&other, b"other").unwrap();
        assert!(is_current_image(Some(&old), &new));
        assert!(is_current_image(Some(&new), &new));
        assert!(!is_current_image(Some(&old), &other));
        assert!(!is_current_image(None, &new));
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn worker_threads_cannot_run_appkit_operations() {
        let result = std::thread::spawn(|| {
            with_appkit::<()>(|_| panic!("AppKit must only run on the main thread"))
        })
        .join()
        .unwrap();
        assert!(result.is_err());
    }

    #[cfg(windows)]
    #[test]
    fn windows_path_normalization_is_case_insensitive_and_uses_backslashes() {
        assert_eq!(
            normalize_windows_path(Path::new("C:/Temp/WallPaper.JPG")),
            r"c:\temp\wallpaper.jpg"
        );
    }

    #[cfg(target_os = "macos")]
    fn screen(index: usize, portrait: bool) -> ScreenOrientation {
        ScreenOrientation {
            screen_index: index,
            is_portrait: portrait,
            width: if portrait { 1080.0 } else { 1920.0 },
            height: if portrait { 1920.0 } else { 1080.0 },
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn landscape_screen_uses_landscape_path() {
        let landscape = PathBuf::from("/tmp/20260326.jpg");
        let portrait = PathBuf::from("/tmp/20260326r.jpg");
        let s = screen(0, false);
        assert_eq!(
            expected_path_for_screen(&s, landscape.as_path(), Some(portrait.as_path())),
            landscape.as_path()
        );
        assert_eq!(
            expected_path_for_screen(&s, landscape.as_path(), None),
            landscape.as_path()
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn portrait_screen_prefers_portrait_path_when_available() {
        let landscape = PathBuf::from("/tmp/20260326.jpg");
        let portrait = PathBuf::from("/tmp/20260326r.jpg");
        let s = screen(2, true);
        assert_eq!(
            expected_path_for_screen(&s, landscape.as_path(), Some(portrait.as_path())),
            portrait.as_path()
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn portrait_screen_falls_back_to_landscape_when_portrait_missing() {
        let landscape = PathBuf::from("/tmp/20260326.jpg");
        let s = screen(2, true);
        assert_eq!(
            expected_path_for_screen(&s, landscape.as_path(), None),
            landscape.as_path()
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn space_restore_keeps_independent_market_paths_for_both_orientations() {
        let mut expected = ExpectedWallpaper {
            landscape: "20261221.jpg".into(),
            portrait: Some("20261221r.jpg".into()),
        };
        let landscape = PathBuf::from("20261221_zh-CN_1234567890abcdef.jpg");
        let portrait = PathBuf::from("20261221_en-US_0123456789abcdefr.jpg");
        expected.remap(&[("20261221.jpg".into(), landscape.clone())]);
        assert_eq!(
            expected.portrait.as_deref(),
            Some(Path::new("20261221r.jpg"))
        );
        expected.remap(&[("20261221r.jpg".into(), portrait.clone())]);
        assert_eq!(expected.landscape, landscape);
        assert_eq!(expected.portrait, Some(portrait));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn portrait_fallback_notice_emits_once_per_screen_per_landscape() {
        // 切换到一张新壁纸 -> 模拟 set_wallpaper_macos 入口的"重置"
        if let Ok(mut state) = PORTRAIT_FALLBACK_NOTICE.lock() {
            state.landscape = Some(PathBuf::from("/tmp/test-a.jpg"));
            state.notified_screens.clear();
        }
        assert!(should_emit_portrait_fallback_notice(2));
        // 同一壁纸 + 同一屏幕 -> 不再触发
        assert!(!should_emit_portrait_fallback_notice(2));
        // 不同屏幕 -> 触发一次
        assert!(should_emit_portrait_fallback_notice(3));
        assert!(!should_emit_portrait_fallback_notice(3));

        // 切换到另一张壁纸 -> 重置
        if let Ok(mut state) = PORTRAIT_FALLBACK_NOTICE.lock() {
            state.landscape = Some(PathBuf::from("/tmp/test-b.jpg"));
            state.notified_screens.clear();
        }
        assert!(should_emit_portrait_fallback_notice(2));
    }
}
