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
use tauri::{AppHandle, Config, Manager};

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
    if env::var("BWN_NATIVE_E2E").as_deref() == Ok("fresh") {
        return fresh_gallery();
    }
    env::current_dir()
        .expect("missing E2E working directory")
        .join("E2E 图库")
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
            for (name, width, height) in [("20250214.jpg", 16, 9), ("20250214r.jpg", 9, 16)] {
                let original = root.join(name);
                image::RgbImage::from_pixel(width, height, image::Rgb([50, 140, 220]))
                    .save(&original)?;
                fs::copy(original, gallery().join(name))?;
            }
        }
        Some("reopen") => {}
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
    let phase = env::var("BWN_NATIVE_E2E")?;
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
    let settings = app.state::<tauri::menu::MenuEvent>();
    crate::tray::handle_menu_event(app, settings.inner().clone());
    let expected = serde_json::to_string(&gallery())?;
    wait_for(
        "open-settings and persisted gallery path",
        &format!(
            r#"document.querySelector("dialog[open] select")?.value === "en-US"
            && document.querySelector("dialog[open]").textContent.includes({expected})"#
        ),
    )?;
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
