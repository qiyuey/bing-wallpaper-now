#[cfg(windows)]
use anyhow::Context;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[cfg(target_os = "windows")]
use log::{info, warn};
#[cfg(target_os = "macos")]
use log::{info, warn};
#[cfg(target_os = "macos")]
use std::collections::HashSet;
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(target_os = "macos")]
use std::sync::{LazyLock, Mutex, OnceLock};
#[cfg(target_os = "macos")]
use tauri::Manager;

#[cfg(target_os = "macos")]
use objc2::rc::Retained;
#[cfg(target_os = "macos")]
use objc2::runtime::AnyObject;
#[cfg(target_os = "macos")]
use objc2::{ClassType, define_class, msg_send, sel};
#[cfg(target_os = "macos")]
use objc2_app_kit::{NSScreen, NSWorkspace};
#[cfg(target_os = "macos")]
use objc2_foundation::{
    MainThreadMarker, NSDictionary, NSNotificationCenter, NSObject, NSString, NSURL,
};

#[cfg(windows)]
use std::iter;
#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;
#[cfg(windows)]
use windows_sys::Win32::UI::WindowsAndMessaging::{
    SPI_GETDESKWALLPAPER, SPI_SETDESKWALLPAPER, SPIF_SENDCHANGE, SPIF_UPDATEINIFILE,
    SystemParametersInfoW,
};

#[cfg(target_os = "macos")]
static EXPECTED_WALLPAPER: Mutex<Option<PathBuf>> = Mutex::new(None);

#[cfg(target_os = "macos")]
static OBSERVER_APP: OnceLock<tauri::AppHandle> = OnceLock::new();

#[cfg(target_os = "macos")]
static RESTORE_PENDING: AtomicBool = AtomicBool::new(false);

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
        .unwrap_or(buffer.len());
    Ok(String::from_utf16_lossy(&buffer[..len]))
}

/// 获取系统当前桌面壁纸路径。
///
/// Windows 返回当前桌面壁纸文件；macOS 返回第一个显示器的当前桌面图片。
/// 如果系统没有返回可用文件路径，则返回 `None`。
pub async fn get_current_wallpaper_path(_app: &tauri::AppHandle) -> Result<Option<PathBuf>> {
    #[cfg(windows)]
    {
        let current_wallpaper = get_current_wallpaper_windows()?;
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
        on_main_thread(_app, |mtm| {
            let screens = NSScreen::screens(mtm);
            Ok((!screens.is_empty())
                .then(|| {
                    get_desktop_image(&NSWorkspace::sharedWorkspace(), &screens.objectAtIndex(0))
                })
                .flatten()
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

#[cfg(target_os = "macos")]
async fn on_main_thread<T: Send + 'static>(
    app: &tauri::AppHandle,
    operation: impl FnOnce(MainThreadMarker) -> Result<T> + Send + 'static,
) -> Result<T> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let result = MainThreadMarker::new()
            .ok_or_else(|| anyhow::anyhow!("AppKit operation must run on the main thread"))
            .and_then(operation);
        let _ = sender.send(result);
    })?;
    receiver.await?
}

#[cfg(target_os = "macos")]
fn get_desktop_image(workspace: &NSWorkspace, screen: &NSScreen) -> Option<PathBuf> {
    let path = PathBuf::from(
        workspace
            .desktopImageURLForScreen(screen)?
            .path()?
            .to_string(),
    );
    Some(path.canonicalize().unwrap_or(path))
}

#[cfg(target_os = "macos")]
define_class!(
    #[unsafe(super(NSObject))]
    #[name = "WallpaperObserver"]
    struct WallpaperObserver;

    impl WallpaperObserver {
        #[unsafe(method(onDesktopChanged:))]
        fn on_desktop_changed(&self, _notification: &AnyObject) {
            schedule_wallpaper_restore();
        }
    }
);

/// 在 macOS 更新桌面后重新检查目标显示器。
#[cfg(target_os = "macos")]
pub(crate) fn schedule_wallpaper_restore() {
    let Some(app) = OBSERVER_APP.get() else {
        return;
    };
    if RESTORE_PENDING.swap(true, Ordering::Relaxed) {
        return;
    }

    // Display changes can arrive in bursts while macOS reconfigures the desktop.
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        let result = on_main_thread(app, |mtm| {
            let path = EXPECTED_WALLPAPER.lock().ok().and_then(|path| path.clone());
            if let Some(path) = path.filter(|path| path.is_file()) {
                let portrait = derive_portrait_path(&path)
                    .and_then(|path| path.canonicalize().ok())
                    .filter(|path| path.is_file());
                apply_wallpaper_macos(mtm, &path, portrait.as_deref(), apply_to_all_displays(app))?;
            }
            Ok(())
        })
        .await;
        RESTORE_PENDING.store(false, Ordering::Relaxed);
        if let Err(error) = result {
            warn!(target: "wallpaper", "恢复壁纸失败: {error}");
        }
    });
}

/// 初始化 macOS 桌面变更观察者。
#[cfg(target_os = "macos")]
pub fn initialize_observer(app: &tauri::AppHandle) {
    if OBSERVER_APP.set(app.clone()).is_err() {
        return;
    }

    let workspace_center = NSWorkspace::sharedWorkspace().notificationCenter();
    let default_center = NSNotificationCenter::defaultCenter();
    let observer: Retained<WallpaperObserver> =
        unsafe { msg_send![WallpaperObserver::class(), new] };
    for (center, name) in [
        (
            &workspace_center,
            "NSWorkspaceActiveSpaceDidChangeNotification",
        ),
        (&workspace_center, "NSWorkspaceScreensDidWakeNotification"),
        (
            &default_center,
            "NSApplicationDidChangeScreenParametersNotification",
        ),
    ] {
        unsafe {
            center.addObserver_selector_name_object(
                &observer,
                sel!(onDesktopChanged:),
                Some(&NSString::from_str(name)),
                None,
            );
        }
    }
    // Keep the observer registered for the lifetime of the app.
    std::mem::forget(observer);
}

#[cfg(target_os = "macos")]
fn apply_to_all_displays(app: &tauri::AppHandle) -> bool {
    app.state::<crate::AppState>()
        .settings_rx
        .borrow()
        .apply_to_all_displays
}

/// 设置桌面壁纸。
pub async fn set_wallpaper(
    _app: &tauri::AppHandle,
    image_path: &Path,
    portrait_image_path: Option<&Path>,
) -> Result<()> {
    if !image_path.is_file() {
        anyhow::bail!("Wallpaper image does not exist: {:?}", image_path);
    }

    #[cfg(target_os = "macos")]
    {
        let app = _app.clone();
        let image_path = image_path.canonicalize()?;
        let portrait_path = portrait_image_path.and_then(|path| path.canonicalize().ok());
        let result = on_main_thread(_app, move |mtm| {
            if let Ok(mut expected) = EXPECTED_WALLPAPER.lock() {
                *expected = Some(image_path.clone());
            }
            apply_wallpaper_macos(
                mtm,
                &image_path,
                portrait_path.as_deref(),
                apply_to_all_displays(&app),
            )
        })
        .await;
        if !matches!(result, Ok(true)) {
            schedule_wallpaper_restore();
        }
        result.map(|_| ())
    }

    #[cfg(windows)]
    {
        let _ = portrait_image_path;
        set_wallpaper_windows(image_path)
    }
}

/// 为目标屏幕应用壁纸，并保留每个屏幕的失败信息。
#[cfg(target_os = "macos")]
fn apply_wallpaper_macos(
    mtm: MainThreadMarker,
    landscape: &Path,
    portrait: Option<&Path>,
    all_displays: bool,
) -> Result<bool> {
    let screens = NSScreen::screens(mtm);
    if screens.is_empty() {
        anyhow::bail!("No screens found");
    }

    if let Ok(mut state) = PORTRAIT_FALLBACK_NOTICE.lock()
        && state.landscape.as_deref() != Some(landscape)
    {
        state.landscape = Some(landscape.to_path_buf());
        state.notified_screens.clear();
    }

    let workspace = NSWorkspace::sharedWorkspace();
    let options = NSDictionary::new();
    let mut errors = Vec::new();
    let mut verified = true;
    for index in 0..target_screen_count(screens.len(), all_displays) {
        let screen = screens.objectAtIndex(index);
        let orientation = screen_orientation(&screen, index);
        let path = expected_path_for_screen(&orientation, landscape, portrait);
        if get_desktop_image(&workspace, &screen).as_deref() == Some(path) {
            continue;
        }

        if orientation.is_portrait
            && portrait.is_none()
            && should_emit_portrait_fallback_notice(index)
        {
            info!(target: "wallpaper", "屏幕 {index} 是竖屏，但竖屏壁纸不存在，将使用横屏壁纸");
        }
        let path_str = path
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("Invalid path encoding"))?;
        let url = NSURL::fileURLWithPath(&NSString::from_str(path_str));
        // SAFETY: AppKit runs on the main thread and the options dictionary is empty.
        match unsafe {
            workspace.setDesktopImageURL_forScreen_options_error(&url, &screen, &options)
        } {
            Ok(()) => {
                if get_desktop_image(&workspace, &screen).as_deref() != Some(path) {
                    verified = false;
                    warn!(target: "wallpaper", "屏幕 {index} 的壁纸尚未更新为 {path:?}");
                }
            }
            Err(error) => errors.push(format!("Screen {index}: {}", error.localizedDescription())),
        }
    }
    if !errors.is_empty() {
        anyhow::bail!(
            "Failed to set wallpaper for some screens: {}",
            errors.join("; ")
        );
    }
    Ok(verified)
}

#[cfg(target_os = "macos")]
fn target_screen_count(count: usize, all_displays: bool) -> usize {
    // NSScreen lists the primary display first.
    if all_displays { count } else { count.min(1) }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScreenOrientation {
    pub screen_index: usize,
    pub is_portrait: bool,
    pub width: f64,
    pub height: f64,
}

#[cfg(target_os = "macos")]
fn screen_orientation(screen: &NSScreen, screen_index: usize) -> ScreenOrientation {
    let frame = screen.frame();
    ScreenOrientation {
        screen_index,
        is_portrait: frame.size.height > frame.size.width,
        width: frame.size.width,
        height: frame.size.height,
    }
}

/// 获取所有或目标屏幕的方向信息。
pub async fn get_screen_orientations(
    _app: &tauri::AppHandle,
    _targets_only: bool,
) -> Result<Vec<ScreenOrientation>> {
    #[cfg(target_os = "macos")]
    {
        let app = _app.clone();
        on_main_thread(_app, move |mtm| {
            let screens = NSScreen::screens(mtm);
            let count =
                target_screen_count(screens.len(), !_targets_only || apply_to_all_displays(&app));
            Ok((0..count)
                .map(|index| screen_orientation(&screens.objectAtIndex(index), index))
                .collect())
        })
        .await
    }

    #[cfg(target_os = "windows")]
    Ok(Vec::new())
}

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

/// 由"横屏壁纸路径"派生"竖屏壁纸路径"（仅做路径推断，不检查文件是否存在）。
///
/// 规则：`/foo/20260326.jpg` -> `/foo/20260326r.jpg`
#[cfg(target_os = "macos")]
fn derive_portrait_path(landscape: &Path) -> Option<PathBuf> {
    let parent = landscape.parent()?;
    let stem = landscape.file_stem()?.to_str()?;
    Some(parent.join(format!("{}r.jpg", stem)))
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
    #[cfg(windows)]
    use super::normalize_windows_path;
    #[cfg(target_os = "macos")]
    use super::*;
    #[cfg(windows)]
    use std::path::Path;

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
    fn disabled_multi_display_targets_only_the_primary_screen() {
        assert_eq!(target_screen_count(0, false), 0);
        assert_eq!(target_screen_count(3, false), 1);
        assert_eq!(target_screen_count(3, true), 3);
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
    fn derive_portrait_path_appends_r_suffix() {
        assert_eq!(
            derive_portrait_path(Path::new("/foo/20260326.jpg")),
            Some(PathBuf::from("/foo/20260326r.jpg"))
        );
        assert_eq!(
            derive_portrait_path(Path::new("/Pictures/Bing/2026-04-11.png")),
            Some(PathBuf::from("/Pictures/Bing/2026-04-11r.jpg"))
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn portrait_fallback_notice_emits_once_per_screen_per_landscape() {
        // 切换到一张新壁纸 -> 模拟 set_wallpaper_for_all_screens_by_orientation 入口的"重置"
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
