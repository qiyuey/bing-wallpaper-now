# Bing Wallpaper Now

[English](README.md) | [中文](README.zh.md)

> **AI 助手 / 命令行代理使用**：请直接阅读 [AI_INSTALL.md](AI_INSTALL.md)，其中提供覆盖全部平台（macOS / Windows，x64 / ARM64）的可复制即运行的安装命令。

一个跨平台桌面应用，自动获取并设置 Bing 每日精美壁纸。

[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey)](https://github.com/qiyuey/bing-wallpaper-now/releases)
[![License](https://img.shields.io/badge/license-Anti--996-blue)](https://github.com/996icu/996.ICU)

![Bing Wallpaper Now](docs/images/screenshot.png)

## 📦 下载安装

从 [GitHub Releases](https://github.com/qiyuey/bing-wallpaper-now/releases) 下载最新版本：

- **Windows**: `.msi` 安装包
- **macOS Apple Silicon**: `.dmg` 磁盘镜像

### macOS 通过 Homebrew 安装

```bash
brew tap qiyuey/tap
brew install --cask bing-wallpaper-now
```

### Windows 通过 WinGet 安装

```bash
winget install Qiyuey.BingWallpaperNow
```

### macOS 安装说明

若出现"应用已损坏"或"无法打开"，在终端执行（需要管理员权限时可在前面加 sudo）：

```bash
xattr -rd com.apple.quarantine "/Applications/Bing Wallpaper Now.app"
```

## ✨ 为什么选择 Bing Wallpaper Now

### 轻量现代

- **Tauri 2.0 构建** — Rust 后端 + React 前端，非 Electron，内存占用低、启动快
- **2 平台原生支持** — macOS (Apple Silicon)、Windows (x64 / ARM64)
- **隐私优先** — 无遥测、无追踪，壁纸来自 Bing，更新来自 GitHub，应用数据保存在本地

### 竖屏壁纸（macOS）

- **自动识别竖屏显示器**，为竖屏下载专属 1080×1920 壁纸
- 多显示器混合横竖屏场景下，每块屏幕自动匹配正确方向的壁纸
- Windows 使用同一张横屏壁纸

### macOS 深度优化

- **多显示器** — 通过 NSWorkspace 原生 API 同时为所有显示器设置壁纸
- **全屏应用** — 正确处理全屏 / Split View 场景，不丢壁纸
- **Space 自动恢复** — 切换 Space 或退出全屏时自动恢复壁纸并验证
- **纯托盘运行** — 不在 Dock 显示图标，不占任务栏

### 更多特性

- 📸 每日自动获取 Bing UHD 壁纸，一键设为桌面
- 🔄 应用内自动更新，带进度显示和签名校验
- 🎨 浅色 / 深色 / 跟随系统主题
- ⚙️ 自定义保存目录、壁纸市场、启动选项
- 📂 按市场和图源分别缓存，支持导入、导出和修复

## ❓ 常见问题

**问：怎么设置壁纸？**
**答：** 点击图片可预览大图，点击「设置壁纸」应用到桌面。右下角的外链图标可打开 Bing 详情。

**问：关闭窗口后应用还在运行吗？**
**答：** 是的，关闭窗口只是最小化到系统托盘。点击托盘图标重新打开窗口，右键可退出。

**问：壁纸保存在哪里？**
**答：** 默认在系统图片目录下的"Bing Wallpaper Now"文件夹，可在设置中更改。

**问：占用多少存储空间？**
**答：** 占用随下载数量和图片大小增长。索引最多保留 2000 个日期，不会自动删除旧图片。

**问：升级后原来的图片会怎样？**
**答：** 首次读取会把 v4 或 v5 索引迁移到 v6。同日同方向、内容完全一致的图片只存一份，各市场保留独立说明。
新版会先写入索引，核对图片并确认桌面已切换到新路径，再移除重复的旧文件名。
无法确认归属时会按市场补图，未找到等价图片的旧文件会保留。每补完一张就核对并清理对应的旧名，中断后可以继续迁移。

**问：图库缺图或还有重复文件怎么办？**
**答：** 在「设置 → 存储与数据」中点击「修复」。应用会核对当前目录下各市场的索引和图片，联网补回缺图和能确认来源的截断文件。
同日同方向的重复图片只保留一份。无法确认归属的原图会保留，损坏或不支持的索引不会被覆盖。
关闭设置后修复会继续，再次打开可查看进度。

**问：离线时可以使用吗？**
**答：** 可以，已下载的壁纸随时可以离线设置。

**问：为什么出现"市场不匹配"提示？**
**答：** Bing 在某些地区会忽略所选市场，返回其他地区的壁纸。应用会自动适配，不影响使用。

## 📞 支持与反馈

- **问题反馈**: [GitHub Issues](https://github.com/qiyuey/bing-wallpaper-now/issues)
- **功能建议**: 随时欢迎！

## 🤝 参与贡献

想要帮助改进 Bing Wallpaper Now？欢迎贡献！

请阅读 [AGENTS.md](AGENTS.md) 了解开发环境搭建、编码规范、项目结构和工作流程。

## 📄 许可证

MIT 许可证 - 详见 [LICENSE](LICENSE) 文件。

本项目同时支持[反 996 许可证](https://github.com/996icu/996.ICU)。我们倡导：

- ⏰ 合理的工作时间
- 🏖️ 工作与生活的平衡
- 💪 开发者的身心健康

**工作生活平衡很重要，向 996 说不！💪**

## 🙏 致谢

- [Bing](https://www.bing.com) - 提供精美的每日壁纸
- AI 辅助工具
