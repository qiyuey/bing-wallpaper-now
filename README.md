# Bing Wallpaper Now

[English](README.md) | [中文](README.zh.md)

> **For AI agents / CLI assistants**: see [AI_INSTALL.md](AI_INSTALL.md) for
> copy-paste-runnable install commands across all platforms
> (macOS / Windows, x64 / ARM64).

A cross-platform desktop app to automatically fetch and set Bing's daily beautiful wallpapers.

[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey)](https://github.com/qiyuey/bing-wallpaper-now/releases)
[![License](https://img.shields.io/badge/license-Anti--996-blue)](https://github.com/996icu/996.ICU)

![Bing Wallpaper Now](docs/images/screenshot.png)

## 📦 Download & Install

Get the latest version from [GitHub Releases](https://github.com/qiyuey/bing-wallpaper-now/releases):

- **Windows**: `.msi` installer
- **macOS Apple Silicon**: `.dmg` disk image

### macOS via Homebrew

```bash
brew tap qiyuey/tap
brew install --cask bing-wallpaper-now
```

### Windows via WinGet

```bash
winget install Qiyuey.BingWallpaperNow
```

### macOS Installation Note

If you see "App is damaged or cannot be opened", run the following in Terminal (add `sudo` in front if needed):

```bash
xattr -rd com.apple.quarantine "/Applications/Bing Wallpaper Now.app"
```

## ✨ Why Bing Wallpaper Now

### Lightweight & Modern

- **Built with Tauri 2.0** — Rust backend + React frontend, not Electron. Low memory, fast startup
- **2 native platform builds** — macOS (Apple Silicon), Windows (x64 / ARM64)
- **Privacy first** — No telemetry, no tracking. Bing supplies wallpapers and GitHub supplies updates. App data stays local

### Portrait Display Support (macOS)

- **Auto-detects portrait monitors** and downloads dedicated 1080×1920 wallpapers
- Mixed landscape/portrait multi-monitor setups get the correct orientation per screen
- Windows uses one landscape image across displays

### Deep macOS Integration

- **Multi-monitor** — Sets wallpaper on all displays via native NSWorkspace API
- **Fullscreen & Split View** — Correctly handles wallpapers in fullscreen apps
- **Space auto-restore** — Automatically restores and verifies wallpaper when switching Spaces or exiting fullscreen
- **Tray-only** — No Dock icon, no taskbar clutter

### More Features

- 📸 Auto-fetch Bing UHD wallpapers daily, one click to set
- 🔄 In-app auto-update with progress and signature verification
- 🎨 Light / dark / system-follow themes
- ⚙️ Custom save directory, wallpaper market, startup options
- 📂 Local cache by market and image source, with import, export and repair

## ❓ FAQ

**Q: How do I set a wallpaper?**
**A:** Click an image to preview it. Choose **Set Wallpaper** to apply it. The external link opens details on Bing.

**Q: Does the app keep running after closing the window?**
**A:** Yes, closing the window minimizes it to the system tray. Click the tray icon to reopen, right-click to quit.

**Q: Where are my wallpapers saved?**
**A:** By default in a "Bing Wallpaper Now" folder under your system pictures directory. You can change this in settings.

**Q: How much storage does it use?**
**A:** Usage grows with downloads. The index tracks up to 2,000 dates. Older images are not deleted automatically.

**Q: What happens to my existing images after upgrading?**
**A:** The app upgrades v4 and v5 indexes to v6. Identical images for the same day and orientation share one file.
Each market keeps its own metadata. The app commits the updated index, verifies matching images and
checks the desktop uses the new path before removing redundant filenames. If a match is uncertain,
the old image stays in place while missing market images download. The app checks each completed download
and removes its matching old name before moving on. Interrupted migrations resume automatically.

**Q: How do I fix missing or duplicate wallpapers?**
**A:** Open **Settings → Storage & Data → Repair**. The app checks all indexed markets in the current
folder and uses Bing to recover missing images and verified partial downloads. It keeps unidentified
originals and leaves unreadable or unsupported indexes untouched. You can close Settings during a repair
and reopen it to check progress.

**Q: Can I use it offline?**
**A:** Yes, previously downloaded wallpapers can be set anytime without internet.

**Q: Why does a "market mismatch" warning appear?**
**A:** Bing may ignore your selected market in some regions and return
wallpapers from another. The app adapts automatically — no action needed.

## 📞 Support & Feedback

- **Report issues**: [GitHub Issues](https://github.com/qiyuey/bing-wallpaper-now/issues)
- **Feature requests**: Always welcome!

## 🤝 Contributing

Want to help make Bing Wallpaper Now better? You're welcome!

Please read [AGENTS.md](AGENTS.md) for development setup, code style, project structure, and workflow guidelines.

## 📄 License

MIT License - see [LICENSE](LICENSE).

Project also supports the [Anti-996 License](https://github.com/996icu/996.ICU), advocating for:

- ⏰ Reasonable working hours
- 🏖️ Work-life balance
- 💪 Developer well-being

**Say NO to 996, prioritize your well-being! 💪**

## 🙏 Acknowledgments

- [Bing](https://www.bing.com) - Beautiful daily wallpapers
- AI-assisted tools
