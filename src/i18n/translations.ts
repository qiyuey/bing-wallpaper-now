// 多语言配置
// 支持的语言类型："auto" 表示跟随系统
export type Language = "auto" | "zh-CN" | "en-US";

// 翻译内容
export const translations = {
  "zh-CN": {
    // App
    appTitle: "Bing Wallpaper",
    appSubtitle: "Now",
    // 通用
    loading: "加载中...",
    error: "错误",
    success: "成功",
    cancel: "取消",
    save: "保存",
    close: "关闭",

    // 壁纸相关
    noWallpapers: "暂无壁纸",
    noWallpapersHint: "请检查网络连接，或在设置中切换壁纸市场。",
    wallpaperError: "设置壁纸失败",
    wallpaperSetSuccess: "壁纸设置成功",
    setWallpaper: "设置壁纸",
    currentWallpaper: "当前壁纸",
    applyingWallpaper: "正在设置…",
    retryApply: "设置失败，重试",
    previewWallpaper: "预览壁纸",
    viewOnBing: "在 Bing 查看",
    refreshFailed: "更新壁纸失败",
    retry: "重新加载",
    imageLoadError: "加载失败",
    imageLoadErrorHint: "请检查网络和保存目录后重试。",

    // 文件夹相关
    folderError: "打开文件夹失败",
    wallpaperDirectoryError: "无法获取壁纸目录",
    openFolder: "打开目录",
    openAction: "打开",
    selectFolder: "更改",
    restoreDefault: "恢复默认目录",
    selectDirectory: "选择壁纸保存目录",

    // 设置相关
    settings: "设置",
    settingsTitle: "设置",
    settingsGroupGeneral: "常规",
    settingsGroupAppearance: "外观",
    settingsGroupStorage: "存储与数据",
    launchAtStartup: "开机自启动",
    autoUpdate: "自动应用新壁纸",
    autoUpdateHint:
      "开启时：自动获取新壁纸，并在检测到更新的壁纸时自动应用该壁纸\n关闭时：只有手动点击设置壁纸才会设置，但是仍然会自动获取新壁纸",
    newWallpaperNotification: "发现新壁纸时通知",
    theme: "主题",
    themeSystem: "跟随系统",
    themeLight: "浅色",
    themeDark: "深色",
    language: "语言",
    languageAuto: "自动",
    languageZhCN: "中文",
    languageEnUS: "English",
    market: "壁纸市场",
    marketHint: "壁纸来源与界面语言可分别设置。",
    dismissMarketMismatch: "关闭市场提示",
    showDataStats: "显示壁纸统计",
    marketRegionAsiaPacific: "亚太",
    marketRegionEurope: "欧洲",
    marketRegionAmericas: "美洲",
    marketRegionAfrica: "非洲",
    marketMismatchWarning:
      "已选择 {requestedMkt}，Bing 实际返回了 {actualMkt} 的壁纸。",
    saveDirectory: "保存目录",
    dataActions: "数据管理",
    dataStatsSummary: "{count} 张壁纸 · {range}",
    dataStatsSummaryOne: "1 张壁纸 · {range}",
    dataStatsEmpty: "0 张壁纸",
    dataStatsUnknownRange: "日期未知",
    dataStatsError: "无法读取壁纸数据",
    settingsLoading: "加载设置中...",
    settingsSaveError: "保存设置失败",
    settingsFolderSelectError: "选择文件夹失败",
    testWallpaperNotification: "预览",
    testingWallpaperNotification: "发送中…",
    testWallpaperNotificationSent: "已发送",
    retryWallpaperNotification: "重试",
    testWallpaperNotificationError: "预览通知发送失败。",

    // 导入
    importData: "数据导入",
    importDataHint: "从其他 Bing Wallpaper Now 的壁纸目录导入历史数据",
    importAction: "导入",
    importSelectDirectory: "选择目录并导入",
    importInProgress: "导入中...",
    importSuccess: "新增 {new} 条 · 更新 {updated} 条 · 复制 {images} 张",
    importMetadataSkipped: "{count} 条元数据已跳过",
    importImagesFailed: "{count} 张图片复制失败",
    warningSeparator: "，",
    transferNotDirectory: "所选路径不是有效目录",
    importNoData: "所选目录中没有可导入的数据",
    importAlreadyUpToDate: "所有数据已是最新，无需导入",
    importError: "导入失败",
    importSameDirectory: "不能从当前壁纸目录导入",

    // 导出
    exportData: "数据导出",
    exportDataHint: "将壁纸信息和图片导出到指定目录，可用于备份或迁移",
    exportAction: "导出",
    exportSelectDirectory: "选择目录并导出",
    exportInProgress: "导出中...",
    exportSuccess: "新增 {new} 条 · 更新 {updated} 条 · 复制 {images} 张",
    exportMetadataSkipped: "{count} 条元数据已跳过",
    exportImagesFailed: "{count} 张图片复制失败",
    exportAlreadyUpToDate: "目标目录数据已是最新，无需导出",
    exportError: "导出失败",
    exportSameDirectory: "不能导出到当前壁纸目录",
    exportNoData: "当前没有可导出的数据",

    // 图库修复
    repairAction: "修复",
    repairInProgress: "修复中…",
    repairProgress: "修复中 {completed}/{total}",
    repairHint:
      "自动核对当前图库，移除重复图片。恢复缺失的壁纸可能需要联网。无法确认归属的原图会保留。",
    repairClean: "无需修复",
    repairRecovered: "已恢复 {count} 张",
    repairRemovedOne: "已移除 1 张重复图片",
    repairRemoved: "已移除 {count} 张重复图片",
    repairUnresolvedOne: "保留 1 个未处理文件",
    repairUnresolved: "保留 {count} 个未处理文件",
    repairFailedImages: "{count} 张恢复失败，可重试",
    repairCorruptIndex: "图库索引已损坏，无法修复",
    repairUnsupportedIndex: "暂不支持此图库索引版本",
    repairAlreadyRunning: "图库正在修复，请稍后重试",
    repairDirectoryChanged: "图库目录已更改，请重试",
    repairError: "修复失败，请重试",

    // 关于
    about: "关于",
    aboutTitle: "Bing Wallpaper Now",
    aboutVersion: "版本",
    aboutDescription:
      "每日自动获取并更新必应壁纸，支持高清壁纸下载和桌面壁纸设置。",
    aboutGitHub: "GitHub 仓库",
    aboutCopyright: "© 2026 Bing Wallpaper Now",

    // 状态
    lastUpdate: "上次更新",
    currentMarket: "市场",
    refresh: "更新",

    // 版本检查
    checkForUpdates: "检查更新",
    checkingForUpdates: "检查中...",
    updateAvailable: "有新版本可用",
    updateAvailableMessage: "安装 {version} 后应用将重新启动。",
    updateAvailableHint: "发现新版本 {version}，点击前往下载",
    downloadUpdate: "前往下载",
    goToUpdate: "前往更新",
    viewRelease: "详情",
    downloadAndInstall: "安装",
    downloading: "下载中...",
    downloadProgress: "下载中 {percent}%",
    downloadFailed: "下载失败",
    installing: "正在安装，请稍候…",
    installFailed: "安装失败",
    restarting: "已安装，正在重启…",
    restartFailed: "更新已安装，重启失败。请重试或手动重启应用",
    retryRestart: "重新启动",
    cancelDownload: "取消下载",
    ignoreThisVersion: "忽略",
    noUpdateAvailable: "已是最新版本",
    updateCheckError: "检查更新失败",
    updateCheckFailed: "无法检查更新，请稍后重试",

    // 托盘菜单
    showWindow: "显示窗口",
    refreshWallpaper: "更新壁纸",
    openFolderMenu: "打开保存目录",
    settingsMenu: "打开设置",
    aboutMenu: "关于",
    quit: "退出",
  },
  "en-US": {
    // App
    appTitle: "Bing Wallpaper",
    appSubtitle: "Now",
    // 通用
    loading: "Loading...",
    error: "Error",
    success: "Success",
    cancel: "Cancel",
    save: "Save",
    close: "Close",

    // 壁纸相关
    noWallpapers: "No wallpapers",
    noWallpapersHint:
      "Check your connection or change the wallpaper market in Settings.",
    wallpaperError: "Failed to set wallpaper",
    wallpaperSetSuccess: "Wallpaper set successfully",
    setWallpaper: "Set Wallpaper",
    currentWallpaper: "Current wallpaper",
    applyingWallpaper: "Applying…",
    retryApply: "Failed · Retry",
    previewWallpaper: "Preview wallpaper",
    viewOnBing: "View on Bing",
    refreshFailed: "Refresh failed",
    retry: "Retry",
    imageLoadError: "Load Failed",
    imageLoadErrorHint: "Check your connection and save directory, then retry.",

    // 文件夹相关
    folderError: "Failed to open folder",
    wallpaperDirectoryError: "Failed to get wallpaper directory",
    openFolder: "Open Folder",
    openAction: "Open",
    selectFolder: "Change",
    restoreDefault: "Restore Default",
    selectDirectory: "Select Wallpaper Save Directory",

    // 设置相关
    settings: "Settings",
    settingsTitle: "Settings",
    settingsGroupGeneral: "General",
    settingsGroupAppearance: "Appearance",
    settingsGroupStorage: "Storage & Data",
    launchAtStartup: "Launch at Startup",
    autoUpdate: "Auto Apply New Wallpaper",
    autoUpdateHint:
      "When enabled: Automatically fetch new wallpapers and apply them when detected\nWhen disabled: Only set wallpaper when manually clicked, but still automatically fetch new wallpapers",
    newWallpaperNotification: "Notify When New Wallpaper Arrives",
    theme: "Theme",
    themeSystem: "System",
    themeLight: "Light",
    themeDark: "Dark",
    language: "Language",
    languageAuto: "Auto",
    languageZhCN: "中文",
    languageEnUS: "English",
    market: "Wallpaper Market",
    marketHint: "Wallpaper region and interface language are independent.",
    dismissMarketMismatch: "Dismiss market notice",
    showDataStats: "Show wallpaper statistics",
    marketRegionAsiaPacific: "Asia Pacific",
    marketRegionEurope: "Europe",
    marketRegionAmericas: "Americas",
    marketRegionAfrica: "Africa",
    marketMismatchWarning:
      "You chose {requestedMkt}. Bing returned {actualMkt} wallpapers.",
    saveDirectory: "Save Directory",
    dataActions: "Library",
    dataStatsSummary: "{count} wallpapers · {range}",
    dataStatsSummaryOne: "1 wallpaper · {range}",
    dataStatsEmpty: "0 wallpapers",
    dataStatsUnknownRange: "Unknown date",
    dataStatsError: "Failed to read wallpaper data",
    settingsLoading: "Loading settings...",
    settingsSaveError: "Failed to save settings",
    settingsFolderSelectError: "Failed to select folder",
    testWallpaperNotification: "Preview",
    testingWallpaperNotification: "Sending…",
    testWallpaperNotificationSent: "Sent",
    retryWallpaperNotification: "Retry",
    testWallpaperNotificationError: "Could not send the preview notification.",

    // 导入
    importData: "Data Import",
    importDataHint:
      "Import historical data from another Bing Wallpaper Now wallpaper directory",
    importAction: "Import",
    importSelectDirectory: "Select Directory & Import",
    importInProgress: "Importing...",
    importSuccess: "{new} added · {updated} updated · {images} copied",
    importMetadataSkipped: "{count} skipped",
    importImagesFailed: "{count} failed to copy",
    warningSeparator: ", ",
    transferNotDirectory: "The selected path is not a valid directory",
    importNoData: "No importable data found in the selected directory",
    importAlreadyUpToDate: "All data is already up to date, nothing to import",
    importError: "Import failed",
    importSameDirectory: "Cannot import from the current wallpaper directory",

    // 导出
    exportData: "Data Export",
    exportDataHint:
      "Export current wallpaper data to a specified directory for backup or migration",
    exportAction: "Export",
    exportSelectDirectory: "Select Directory & Export",
    exportInProgress: "Exporting...",
    exportSuccess: "{new} added · {updated} updated · {images} copied",
    exportMetadataSkipped: "{count} skipped",
    exportImagesFailed: "{count} failed to copy",
    exportAlreadyUpToDate:
      "Target directory is already up to date, nothing to export",
    exportError: "Export failed",
    exportSameDirectory: "Cannot export to the current wallpaper directory",
    exportNoData: "No data available to export",

    // Library repair
    repairAction: "Repair",
    repairInProgress: "Repairing…",
    repairProgress: "Repairing {completed}/{total}",
    repairHint:
      "Check this library and remove duplicates. Restoring missing wallpapers may require internet access. Unidentified originals are kept.",
    repairClean: "No repairs needed",
    repairRecovered: "{count} recovered",
    repairRemovedOne: "1 duplicate removed",
    repairRemoved: "{count} duplicates removed",
    repairUnresolvedOne: "1 file left untouched",
    repairUnresolved: "{count} files left untouched",
    repairFailedImages: "{count} failed to recover. Try again.",
    repairCorruptIndex: "Cannot repair a damaged library index.",
    repairUnsupportedIndex: "This library index version is unsupported.",
    repairAlreadyRunning: "Repair in progress. Try again later.",
    repairDirectoryChanged: "The library folder changed. Try again.",
    repairError: "Repair failed. Try again.",

    // 关于
    about: "About",
    aboutTitle: "Bing Wallpaper Now",
    aboutVersion: "Version",
    aboutDescription:
      "Automatically fetch and update Bing wallpapers daily, with support for HD wallpaper downloads and desktop wallpaper settings.",
    aboutGitHub: "GitHub Repository",
    aboutCopyright: "© 2026 Bing Wallpaper Now",

    // 状态
    lastUpdate: "Last Update",
    currentMarket: "Market",
    refresh: "Refresh",

    // 版本检查
    checkForUpdates: "Check for Updates",
    checkingForUpdates: "Checking...",
    updateAvailable: "Update Available",
    updateAvailableMessage: "The app will restart after installing {version}.",
    updateAvailableHint:
      "New version {version} is available, click to download",
    downloadUpdate: "Download",
    goToUpdate: "Go to Update",
    viewRelease: "View",
    downloadAndInstall: "Install",
    downloading: "Downloading...",
    downloadProgress: "Downloading {percent}%",
    downloadFailed: "Download failed",
    installing: "Installing, please wait…",
    installFailed: "Installation failed",
    restarting: "Update installed, restarting…",
    restartFailed:
      "Update installed. Restart failed. Try again or restart the app manually",
    retryRestart: "Restart",
    cancelDownload: "Cancel Download",
    ignoreThisVersion: "Ignore",
    noUpdateAvailable: "Already up to date",
    updateCheckError: "Update Check Failed",
    updateCheckFailed: "Unable to check for updates, please try again later",

    // 托盘菜单
    showWindow: "Show Window",
    refreshWallpaper: "Refresh Wallpaper",
    openFolderMenu: "Open Save Directory",
    settingsMenu: "Open Settings",
    aboutMenu: "About",
    quit: "Quit",
  },
} as const;

// 翻译键值类型（在 translations 定义之后）
export type TranslationKey = keyof (typeof translations)["zh-CN"];

/**
 * 检测系统语言
 */
export function detectSystemLanguage(): "zh-CN" | "en-US" {
  // 优先使用标准的 navigator.language
  // 对于旧版 IE，使用类型守卫安全访问 userLanguage
  const systemLang =
    window.navigator.language ||
    ("userLanguage" in window.navigator
      ? (window.navigator as { userLanguage?: string }).userLanguage
      : undefined);

  if (systemLang && systemLang.startsWith("zh")) {
    return "zh-CN";
  }
  return "en-US";
}
