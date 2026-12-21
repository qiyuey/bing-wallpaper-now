//! Debug-only native smoke test. Use the real window, IPC handlers and asset protocol.
use crate::{AppSettings, AppState};
use anyhow::{Context, Result, ensure};
use std::{
    env, fs,
    path::{Path, PathBuf},
    sync::{atomic::Ordering, mpsc},
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Config, Listener, Manager};

/// Check the actual AppKit image before hiding the isolated test tray item.
#[cfg(target_os = "macos")]
pub(super) fn check_menu_bar_icon(tray: &tauri::tray::TrayIcon) -> tauri::Result<()> {
    tray.with_inner_tray_icon(|inner| {
        let mtm = objc2::MainThreadMarker::new().expect("menu bar access requires the main thread");
        let item = inner.ns_status_item().expect("missing menu bar item");
        let button = item.button(mtm).expect("missing menu bar button");
        let image = button.image().expect("missing menu bar image");
        let size = image.size();
        assert_eq!(
            (size.width, size.height),
            (18.0, 18.0),
            "menu bar size in points"
        );
        assert!(
            image.isTemplate(),
            "menu bar image must follow system appearance"
        );
    })
}

/// Only populated for an isolated debug application. The host is always loopback.
pub(super) static BING_ORIGIN: std::sync::OnceLock<String> = std::sync::OnceLock::new();

fn fresh_gallery() -> PathBuf {
    env::current_dir()
        .expect("missing E2E working directory")
        .join("New gallery")
}

/// The feature alone (e.g. cargo --all-features) must leave normal startup intact.
pub(super) fn enabled(config: &Config) -> bool {
    config.identifier == "top.qiyuey.wallpaper.e2e"
}

/// The runner launches the binary with a fresh temporary working directory.
pub(super) fn gallery() -> PathBuf {
    let root = env::current_dir().expect("missing E2E working directory");
    match env::var("BWN_NATIVE_E2E").as_deref() {
        Ok("fresh") => fresh_gallery(),
        Ok("overlap" | "repair") => root.join("Overlapping markets"),
        _ => root.join("E2E 图库"),
    }
}

/// Check isolation before plugins, windows or IPC start. Never reseed on restart.
pub(super) fn prepare(config: &Config) -> Result<bool> {
    let phase = env::var_os("BWN_NATIVE_E2E");
    ensure!(
        enabled(config) == phase.is_some(),
        "native E2E config and runner must be used together"
    );
    if !enabled(config) {
        return Ok(false);
    }
    let root = env::current_dir()?;
    ensure!(
        root.parent()
            .context("missing temp parent")?
            .canonicalize()?
            == env::temp_dir().canonicalize()?
            && root
                .file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with("bwn-native-"))
            && !gallery().is_symlink(),
        "invalid native E2E directory"
    );
    let port: u16 = env::var("BWN_NATIVE_E2E_PORT")?.parse()?;
    BING_ORIGIN
        .set(format!("http://127.0.0.1:{port}"))
        .expect("already initialized");
    match phase.as_deref().and_then(|s| s.to_str()) {
        Some("seed") => {
            image::RgbImage::from_pixel(16, 9, image::Rgb([205, 120, 25]))
                .save(root.join("20250213.jpg"))?;
            image::RgbImage::from_pixel(32, 18, image::Rgb([135, 218, 122]))
                .save(root.join("US-only.jpg"))?;
            for (name, width, height) in [("20250214.jpg", 16, 9), ("20250214r.jpg", 9, 16)] {
                let original = root.join(name);
                image::RgbImage::from_pixel(width, height, image::Rgb([50, 140, 220]))
                    .save(&original)?;
                fs::copy(original, gallery().join(name))?;
            }
        }
        Some("reopen" | "overlap" | "repair") => {}
        Some("fresh") => ensure!(
            fs::read_dir(gallery())?.next().is_none(),
            "expected an empty gallery"
        ),
        _ => anyhow::bail!("unknown native E2E phase"),
    }
    Ok(true)
}

/// A missing or unreadable test store must never fall back to the user's gallery.
pub(super) fn validate_settings(settings: &AppSettings) -> Result<()> {
    ensure!(
        settings.save_directory.as_deref().map(Path::new) == Some(gallery().as_path())
            && !settings.auto_update
            && !settings.launch_at_startup,
        "invalid isolated settings"
    );
    Ok(())
}

/// Observe the native webview without exposing any test-only commands to JavaScript.
pub(super) fn start(app: AppHandle) {
    thread::spawn(move || match check_webview(&app) {
        Ok(()) => {
            println!("BWN_NATIVE_E2E_OK");
            app.exit(0);
        }
        Err(error) => {
            eprintln!("Native E2E failed: {error:#}");
            app.exit(1);
        }
    });
}

fn check_webview(app: &AppHandle) -> Result<()> {
    let window = app
        .get_webview_window("main")
        .context("missing main window")?;
    let state = app.state::<AppState>();
    let deadline = Instant::now() + Duration::from_secs(25);
    while !state.frontend_ready.load(Ordering::SeqCst) {
        ensure!(
            Instant::now() < deadline,
            "timeout waiting for mark_frontend_ready"
        );
        thread::sleep(Duration::from_millis(100));
    }

    let wait_for = |step: &str, probe: &str| -> Result<()> {
        loop {
            ensure!(Instant::now() < deadline, "timeout waiting for {step}");
            let (tx, rx) = mpsc::channel();
            window.eval_with_callback(probe, move |value| {
                let _ = tx.send(value);
            })?;
            if rx
                .recv_timeout(Duration::from_secs(5))
                .context(step.to_owned())?
                == "true"
            {
                return Ok(());
            }
            thread::sleep(Duration::from_millis(100));
        }
    };
    let open_settings = |market: &str| -> Result<()> {
        let settings = app.state::<tauri::menu::MenuEvent>();
        crate::tray::handle_menu_event(app, settings.inner().clone());
        let expected = serde_json::to_string(&gallery())?;
        wait_for(
            "open-settings and persisted gallery path",
            &format!(
                r#"document.querySelector("dialog[open] select")?.value === "{market}"
            && document.querySelector("dialog[open]").textContent.includes({expected})"#
            ),
        )?;
        Ok(())
    };
    let phase = env::var("BWN_NATIVE_E2E")?;
    if matches!(phase.as_str(), "overlap" | "repair") {
        wait_for(
            "both zh-CN downloads decoded",
            r#"["20250214", "20250213"].every(date => {
                const image = document.querySelector(`button:enabled img[src*="${date}_zh-CN_"]`);
                return image?.complete && image.naturalWidth === 16 && image.naturalHeight === 9;
            })"#,
        )?;
        if phase == "repair" {
            open_settings("zh-CN")?;
            // Local responses can finish before a WebView paint. Check the real IPC event.
            let (tx, rx) = mpsc::channel();
            let listener = app.listen("wallpaper-repair-progress", move |event| {
                if let Ok(value) = serde_json::from_str::<serde_json::Value>(event.payload()) {
                    let _ = tx.send(value);
                }
            });
            check_repair(&wait_for)?;
            app.unlisten(listener);
            ensure!(
                rx.try_iter()
                    .any(|event| event["completed"] == 1 && event["total"] == 2),
                "missing repair progress at 1/2"
            );
        }
        return Ok(());
    }
    if phase == "fresh" {
        wait_for(
            "empty gallery and enabled refresh",
            r#"(() => {
            const refresh = document.querySelector('button[aria-label="Refresh"]:enabled');
            if (!refresh || !document.body.textContent.includes("No wallpapers")) return false;
            refresh.click();
            return true;
        })()"#,
        )?;
    }
    wait_for(
        "decoded gallery JPEG",
        r#"(() => {
        const image = document.querySelector('button:enabled img[alt="Native E2E"]');
        if (!image?.complete || image.naturalWidth !== 16 || image.naturalHeight !== 9
            || !image.currentSrc.includes('20250214_en-US_')) return false;
        image.click();
        return true;
    })()"#,
    )?;
    wait_for(
        "full-size preview",
        r#"(() => {
        const dialog = document.querySelector('dialog[open]');
        if (dialog?.querySelector('img[alt="Native E2E"]')?.naturalWidth !== 16) return false;
        dialog.querySelector('button[aria-label="Close"]').click();
        return true;
    })()"#,
    )?;
    wait_for(
        "preview to close",
        "!document.querySelector('dialog[open]')",
    )?;
    open_settings("en-US")?;
    if phase == "reopen" {
        // Use the same settings command as the folder picker. The next process must read it back.
        tauri::async_runtime::block_on(async {
            let mut updated = state.settings.lock().await.clone();
            updated.save_directory = Some(fresh_gallery().to_string_lossy().into_owned());
            crate::commands::settings::update_settings(updated, app.state(), app.clone())
                .await
                .map_err(anyhow::Error::msg)?;
            ensure!(
                *state.wallpaper_directory.lock().await == fresh_gallery(),
                "directory did not change"
            );
            Ok::<_, anyhow::Error>(())
        })?;
    } else if phase == "fresh" {
        wait_for(
            "notification preview button",
            r#"(() => {
            const preview = [...document.querySelectorAll('dialog[open] button:enabled')]
                .find(button => button.textContent.trim() === "Preview");
            if (!preview) return false;
            preview.click();
            return true;
        })()"#,
        )?;
        wait_for(
            "notification sent confirmation",
            r#"[...document.querySelectorAll('dialog[open] button')]
            .some(button => button.textContent.trim() === "Sent")"#,
        )?;
    }
    Ok(())
}

fn check_repair(wait_for: &dyn Fn(&str, &str) -> Result<()>) -> Result<()> {
    for result in [
        r#"[...document.querySelectorAll('dialog[open] [role="status"]')]
          .some(node => node.textContent.includes("2 recovered")
              && node.textContent.includes("1 duplicate removed"))"#,
        r#"[...document.querySelectorAll('dialog[open] [role="status"]')]
          .some(node => node.textContent.includes("No repairs needed"))"#,
    ] {
        wait_for(
            "enabled Repair button",
            r#"(() => {
            const repair = [...document.querySelectorAll('dialog[open] button:enabled')]
                .find(button => button.textContent.trim() === "Repair");
            if (!repair) return false;
            repair.click();
            return true;
        })()"#,
        )?;
        wait_for("repair result", result)?;
    }

    // Both markets share the first image. The second image has a different width in each.
    for (market, width) in [("en-US", 32), ("zh-CN", 16)] {
        wait_for(
            "market selection",
            &format!(
                r#"(() => {{
            const select = document.querySelector('dialog[open] select:enabled');
            if (!select) return false;
            select.value = "{market}";
            select.dispatchEvent(new Event("change", {{ bubbles: true }}));
            return true;
        }})()"#
            ),
        )?;
        wait_for(
            "both repaired cards after market switch",
            &format!(
                r#"document.querySelector('dialog[open] select')?.value === "{market}"
            && document.querySelector('button:enabled img[alt="{market} 20250214"]')?.naturalWidth === 16
            && document.querySelector('button:enabled img[alt="{market} 20250213"]')?.naturalWidth === {width}"#
            ),
        )?;
    }
    Ok(())
}
