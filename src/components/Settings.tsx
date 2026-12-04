import { useState, useEffect, useCallback } from "react";
import {
  AppSettings,
  MarketStatus,
  MarketGroup,
  WallpaperDataStats,
} from "../types";
import { useSettings } from "../hooks/useSettings";
import { useTheme, Theme } from "../contexts/ThemeContext";
import { useI18n } from "../i18n/I18nContext";
import { showSystemNotification } from "../utils/notification";
import {
  TransferResult,
  TransferMessage,
  TransferTranslations,
  buildTransferMessage,
  buildTransferErrorMessage,
} from "../utils/transferHelpers";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openPath } from "@tauri-apps/plugin-opener";
import { createSafeUnlisten } from "../utils/eventListener";
import { EVENTS } from "../config/ui";
import { cn } from "../utils/cn";
import { SegmentedControl } from "./SegmentedControl";
import styles from "./Settings.module.css";
import modalStyles from "../styles/modal.module.css";
import btnStyles from "../styles/buttons.module.css";

interface SettingsProps {
  onClose: () => void;
  version?: string;
  onLanguageChange?: () => void;
}

function formatEndDate(value: string | null): string | null {
  if (!value) return null;

  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (!match) return value;

  return `${match[1]}.${match[2]}.${match[3]}`;
}

export function Settings({
  onClose,
  version,
  onLanguageChange,
}: SettingsProps) {
  const { settings, loading, updateSettings, getDefaultDirectory } =
    useSettings();
  const { applyThemeToUI } = useTheme();
  const { t, setLanguage } = useI18n();

  const [defaultDir, setDefaultDir] = useState<string>("");
  const [marketGroups, setMarketGroups] = useState<MarketGroup[]>([]);
  const [marketStatus, setMarketStatus] = useState<MarketStatus | null>(null);
  // dismiss 只控制当前打开的 Settings 面板内是否隐藏警告，
  // 下次重新打开 Settings 会重新 pull，如果仍然 mismatch 则重新显示
  const [dismissed, setDismissed] = useState(false);

  const [importing, setImporting] = useState(false);
  const [importMessage, setImportMessage] = useState<TransferMessage | null>(
    null,
  );

  const [exporting, setExporting] = useState(false);
  const [testingNotification, setTestingNotification] = useState(false);
  const [notificationTestError, setNotificationTestError] = useState<
    string | null
  >(null);
  const [exportMessage, setExportMessage] = useState<TransferMessage | null>(
    null,
  );
  const [wallpaperDataStats, setWallpaperDataStats] =
    useState<WallpaperDataStats | null>(null);
  const [wallpaperDataStatsError, setWallpaperDataStatsError] = useState(false);

  useEffect(() => {
    getDefaultDirectory()
      .then((dir) => {
        if (dir) setDefaultDir(dir);
      })
      .catch((err) => {
        // 静默处理错误，不影响组件渲染
        console.error("Failed to get default directory:", err);
      });
  }, [getDefaultDirectory]);

  // 从后端拉取 MarketStatus
  const fetchMarketStatus = useCallback(async () => {
    try {
      const status = await invoke<MarketStatus>("get_market_status");
      setMarketStatus(status);
      setDismissed(false); // 重新拉取时重置 dismiss 状态
    } catch (err) {
      console.error("Failed to fetch market status:", err);
    }
  }, []);

  const fetchWallpaperDataStats = useCallback(async () => {
    try {
      const stats = await invoke<WallpaperDataStats>(
        "get_wallpaper_data_stats",
      );
      setWallpaperDataStats(stats);
      setWallpaperDataStatsError(false);
    } catch (err) {
      console.error("Failed to fetch wallpaper data stats:", err);
      setWallpaperDataStatsError(true);
    }
  }, []);

  // Settings 打开时从后端加载市场列表和 mkt 状态
  useEffect(() => {
    fetchMarketStatus();
    fetchWallpaperDataStats();
    invoke<MarketGroup[]>("get_supported_mkts")
      .then(setMarketGroups)
      .catch((err) => console.error("Failed to load market groups:", err));
  }, [fetchMarketStatus, fetchWallpaperDataStats]);

  // 监听 mkt-status-changed 事件，收到后重新 pull
  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | undefined;

    (async () => {
      try {
        const unlistenFn = await listen(EVENTS.MKT_STATUS_CHANGED, () => {
          if (mounted) {
            fetchMarketStatus();
          }
        });
        const safeUnlisten = createSafeUnlisten(unlistenFn);

        if (mounted) {
          unlisten = safeUnlisten;
        } else {
          safeUnlisten();
        }
      } catch (e) {
        console.error("Failed to bind mkt-status-changed event:", e);
      }
    })();

    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [fetchMarketStatus]);

  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | undefined;

    (async () => {
      try {
        const unlistenFn = await listen("wallpaper-updated", () => {
          if (mounted) {
            fetchWallpaperDataStats();
          }
        });
        const safeUnlisten = createSafeUnlisten(unlistenFn);

        if (mounted) {
          unlisten = safeUnlisten;
        } else {
          safeUnlisten();
        }
      } catch (e) {
        console.error("Failed to bind wallpaper-updated event:", e);
      }
    })();

    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [fetchWallpaperDataStats]);

  // 后端 region ID → 翻译 key 映射
  const regionI18nKey: Record<string, Parameters<typeof t>[0]> = {
    asia_pacific: "marketRegionAsiaPacific",
    europe: "marketRegionEurope",
    americas: "marketRegionAmericas",
    africa: "marketRegionAfrica",
  };

  const handleChange = async (
    field: keyof AppSettings,
    value: string | number | boolean | null,
  ) => {
    if (!settings) return;

    try {
      const updatedSettings = { ...settings, [field]: value };
      await updateSettings(updatedSettings);

      // 如果是主题变化，立即应用到UI
      if (field === "theme" && typeof value === "string") {
        applyThemeToUI(value as Theme);
      }
      // 如果是语言变化，先同步 i18n context 再触发壁纸刷新
      if (field === "language" && typeof value === "string") {
        await setLanguage(value as "auto" | "zh-CN" | "en-US");
        if (onLanguageChange) {
          onLanguageChange();
        }
      }
      if (field === "save_directory") {
        await fetchWallpaperDataStats();
      }
    } catch (err) {
      console.error("Update settings error:", err);
      await showSystemNotification(
        t("settingsSaveError"),
        t("settingsSaveError") + ": " + err,
      );
    }
  };

  const handleSelectFolder = async () => {
    if (!settings) return;

    try {
      const selected = await open({
        directory: true,
        multiple: false,
        defaultPath: settings.save_directory ?? defaultDir,
        title: t("selectDirectory"),
      });

      if (selected && typeof selected === "string") {
        await handleChange("save_directory", selected);
      }
    } catch (err) {
      console.error("Failed to select folder:", err);
      await showSystemNotification(
        t("settingsFolderSelectError"),
        t("settingsFolderSelectError") + ": " + String(err),
      );
    }
  };

  const handleOpenFolder = async () => {
    try {
      const folderPath = await invoke<string>("get_wallpaper_directory");
      await invoke("ensure_wallpaper_directory_exists");
      await openPath(folderPath);
    } catch (err) {
      console.error("Failed to open folder:", err);
      await showSystemNotification(
        t("folderError"),
        `${t("folderError")}: ${String(err)}`,
      );
    }
  };

  const handleTestWallpaperNotification = async () => {
    setTestingNotification(true);
    setNotificationTestError(null);
    try {
      await invoke("send_test_wallpaper_notification");
    } catch (err) {
      console.error("Failed to test wallpaper notification:", err);
      setNotificationTestError(String(err));
    } finally {
      setTestingNotification(false);
    }
  };

  const handleTransfer = async (
    command: string,
    paramKey: string,
    translations: TransferTranslations,
    setMessage: (msg: TransferMessage | null) => void,
    setLoading: (v: boolean) => void,
    onSuccess?: () => Promise<void>,
  ) => {
    setMessage(null);

    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: translations.selectDirectory,
      });

      if (!selected || typeof selected !== "string") return;

      setLoading(true);

      const result = await invoke<TransferResult>(command, {
        [paramKey]: selected,
      });

      setMessage(
        buildTransferMessage(result, translations, t("warningSeparator")),
      );
      await onSuccess?.();
    } catch (err) {
      setMessage(buildTransferErrorMessage(err, translations));
    } finally {
      setLoading(false);
    }
  };

  const handleImport = () =>
    handleTransfer(
      "import_wallpapers",
      "sourceDir",
      {
        selectDirectory: t("importSelectDirectory"),
        success: t("importSuccess"),
        alreadyUpToDate: t("importAlreadyUpToDate"),
        metadataSkipped: t("importMetadataSkipped"),
        imagesFailed: t("importImagesFailed"),
        notDirectory: t("transferNotDirectory"),
        sameDirectory: t("importSameDirectory"),
        noData: t("importNoData"),
        error: t("importError"),
      },
      setImportMessage,
      setImporting,
      fetchWallpaperDataStats,
    );

  const handleExport = () =>
    handleTransfer(
      "export_wallpapers",
      "targetDir",
      {
        selectDirectory: t("exportSelectDirectory"),
        success: t("exportSuccess"),
        alreadyUpToDate: t("exportAlreadyUpToDate"),
        metadataSkipped: t("exportMetadataSkipped"),
        imagesFailed: t("exportImagesFailed"),
        notDirectory: t("transferNotDirectory"),
        sameDirectory: t("exportSameDirectory"),
        noData: t("exportNoData"),
        error: t("exportError"),
      },
      setExportMessage,
      setExporting,
    );

  const dataStatsText = (() => {
    if (wallpaperDataStatsError) {
      return t("dataStatsError");
    }

    if (!wallpaperDataStats) {
      return t("loading");
    }

    if (wallpaperDataStats.count === 0) {
      return t("dataStatsEmpty");
    }

    const earliest = formatEndDate(wallpaperDataStats.earliest_end_date);
    const latest = formatEndDate(wallpaperDataStats.latest_end_date);
    const range =
      earliest && latest
        ? earliest === latest
          ? latest
          : `${earliest} - ${latest}`
        : null;

    const template =
      wallpaperDataStats.count === 1
        ? t("dataStatsSummaryOne")
        : t("dataStatsSummary");

    return template
      .replace("{count}", String(wallpaperDataStats.count))
      .replace("{range}", range ?? t("dataStatsUnknownRange"));
  })();

  if (loading && !settings) {
    return <div className={modalStyles.loading}>{t("settingsLoading")}</div>;
  }

  return (
    <div className={modalStyles.overlay}>
      <div className={modalStyles.modal}>
        <div className={modalStyles.header}>
          <div className={modalStyles.headerLeft}>
            <h2>{t("settingsTitle")}</h2>
            {version && <span className={styles.version}>v{version}</span>}
          </div>
          <button onClick={onClose} className={btnStyles.btnClose}>
            ×
          </button>
        </div>

        <div className={modalStyles.body}>
          <section className={styles.settingsGroup}>
            <h3 className={styles.groupTitle}>{t("settingsGroupGeneral")}</h3>
            <div className={styles.settingRow}>
              <span className={styles.label}>{t("launchAtStartup")}</span>
              <input
                className={styles.switch}
                type="checkbox"
                aria-label={t("launchAtStartup")}
                checked={settings?.launch_at_startup ?? false}
                onChange={(e) =>
                  handleChange("launch_at_startup", e.target.checked)
                }
              />
            </div>
            <div className={styles.settingRow}>
              <span className={styles.label}>{t("autoUpdate")}</span>
              <input
                className={styles.switch}
                type="checkbox"
                aria-label={t("autoUpdate")}
                checked={settings?.auto_update ?? true}
                onChange={(e) => handleChange("auto_update", e.target.checked)}
              />
            </div>
            {navigator.userAgent.includes("Macintosh") && (
              <div className={styles.settingRow}>
                <span className={styles.label}>{t("applyToAllDisplays")}</span>
                <input
                  className={styles.switch}
                  type="checkbox"
                  aria-label={t("applyToAllDisplays")}
                  checked={settings?.apply_to_all_displays ?? true}
                  onChange={(e) =>
                    handleChange("apply_to_all_displays", e.target.checked)
                  }
                />
              </div>
            )}
            <div className={styles.settingBlock}>
              <div className={styles.settingRow}>
                <div className={styles.settingLabelActions}>
                  <span className={styles.label}>
                    {t("newWallpaperNotification")}
                  </span>
                  <button
                    onClick={handleTestWallpaperNotification}
                    className={cn(
                      btnStyles.btn,
                      btnStyles.btnLink,
                      btnStyles.btnSmall,
                      styles.inlineLinkButton,
                    )}
                    type="button"
                    disabled={testingNotification}
                  >
                    {testingNotification
                      ? t("testingWallpaperNotification")
                      : t("testWallpaperNotification")}
                  </button>
                </div>
                <input
                  className={styles.switch}
                  type="checkbox"
                  aria-label={t("newWallpaperNotification")}
                  checked={settings?.new_wallpaper_notification ?? false}
                  onChange={(e) =>
                    handleChange("new_wallpaper_notification", e.target.checked)
                  }
                />
              </div>
              {notificationTestError && (
                <div className={styles.transferError} role="alert">
                  {t("testWallpaperNotificationError")}: {notificationTestError}
                </div>
              )}
            </div>
          </section>

          <section className={styles.settingsGroup}>
            <h3 className={styles.groupTitle}>
              {t("settingsGroupAppearance")}
            </h3>
            <div className={styles.settingRow}>
              <span className={styles.label}>{t("theme")}</span>
              <div className={styles.settingControl}>
                <SegmentedControl
                  name="theme"
                  options={[
                    { value: "system", label: t("themeSystem") },
                    { value: "light", label: t("themeLight") },
                    { value: "dark", label: t("themeDark") },
                  ]}
                  value={(settings?.theme ?? "system") as string}
                  onChange={(v) => handleChange("theme", v as Theme)}
                />
              </div>
            </div>
            <div className={styles.settingRow}>
              <span className={styles.label}>{t("language")}</span>
              <div className={styles.settingControl}>
                <SegmentedControl
                  name="language"
                  options={[
                    { value: "auto", label: t("languageAuto") },
                    { value: "zh-CN", label: t("languageZhCN") },
                    { value: "en-US", label: t("languageEnUS") },
                  ]}
                  value={(settings?.language ?? "auto") as string}
                  onChange={(v) => handleChange("language", v)}
                />
              </div>
            </div>
          </section>

          <section className={styles.settingsGroup}>
            <h3 className={styles.groupTitle}>{t("settingsGroupStorage")}</h3>
            <div className={styles.settingBlock}>
              <div className={styles.settingRow}>
                <span className={styles.label}>{t("market")}</span>
                <div className={styles.settingControl}>
                  <select
                    className={styles.select}
                    value={settings?.mkt ?? "zh-CN"}
                    onChange={async (e) => {
                      await handleChange("mkt", e.target.value);
                      await fetchMarketStatus();
                      if (onLanguageChange) {
                        onLanguageChange();
                      }
                    }}
                  >
                    {marketGroups.map((group) => (
                      <optgroup
                        key={group.region}
                        label={t(regionI18nKey[group.region] ?? "market")}
                      >
                        {group.markets.map((m) => (
                          <option key={m.code} value={m.code}>
                            {m.label} ({m.code})
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </div>
              </div>
              <div className={styles.hint}>{t("marketHint")}</div>
              {marketStatus?.is_mismatch && !dismissed && (
                <div className={styles.mktWarning}>
                  <span>
                    {t("marketMismatchWarning")
                      .replace("{actualMkt}", marketStatus.effective_mkt)
                      .replace("{requestedMkt}", marketStatus.requested_mkt)}
                  </span>
                  <button
                    className={styles.btnDismiss}
                    onClick={() => setDismissed(true)}
                    aria-label="dismiss"
                  >
                    ×
                  </button>
                </div>
              )}
            </div>
            <div className={styles.settingBlock}>
              <div className={styles.settingRow}>
                <span className={styles.label}>{t("saveDirectory")}</span>
                <div className={styles.inlineActions}>
                  <button
                    onClick={handleOpenFolder}
                    className={cn(
                      btnStyles.btn,
                      btnStyles.btnSecondary,
                      btnStyles.btnSmall,
                      styles.controlButton,
                    )}
                    type="button"
                  >
                    {t("openAction")}
                  </button>
                  <button
                    onClick={handleSelectFolder}
                    className={cn(
                      btnStyles.btn,
                      btnStyles.btnSecondary,
                      btnStyles.btnSmall,
                      styles.controlButton,
                    )}
                    type="button"
                  >
                    {t("selectFolder")}
                  </button>
                </div>
              </div>
              <div
                className={styles.dirInfo}
                title={
                  settings?.save_directory ??
                  (defaultDir ? defaultDir : t("loading"))
                }
              >
                {settings?.save_directory ??
                  (defaultDir ? defaultDir : t("loading"))}
              </div>
              {settings?.save_directory &&
                settings.save_directory !== defaultDir && (
                  <button
                    onClick={() => handleChange("save_directory", null)}
                    className={cn(
                      btnStyles.btn,
                      btnStyles.btnLink,
                      btnStyles.btnSmall,
                    )}
                    type="button"
                  >
                    {t("restoreDefault")}
                  </button>
                )}
            </div>

            <div className={styles.settingBlock}>
              <div className={styles.settingRow}>
                <span className={styles.label}>{t("dataActions")}</span>
                <div className={styles.inlineActions}>
                  <button
                    onClick={handleImport}
                    className={cn(
                      btnStyles.btn,
                      btnStyles.btnSecondary,
                      btnStyles.btnSmall,
                      styles.controlButton,
                    )}
                    type="button"
                    title={t("importSelectDirectory")}
                    disabled={importing}
                  >
                    {importing ? t("importInProgress") : t("importAction")}
                  </button>
                  <button
                    onClick={handleExport}
                    className={cn(
                      btnStyles.btn,
                      btnStyles.btnSecondary,
                      btnStyles.btnSmall,
                      styles.controlButton,
                    )}
                    type="button"
                    title={t("exportSelectDirectory")}
                    disabled={exporting}
                  >
                    {exporting ? t("exportInProgress") : t("exportAction")}
                  </button>
                </div>
              </div>
              <div className={styles.dirInfo} title={dataStatsText}>
                {dataStatsText}
              </div>
              {importMessage && (
                <div
                  className={
                    importMessage.type === "success"
                      ? styles.transferSuccess
                      : styles.transferError
                  }
                >
                  {importMessage.text}
                </div>
              )}
              {exportMessage && (
                <div
                  className={
                    exportMessage.type === "success"
                      ? styles.transferSuccess
                      : styles.transferError
                  }
                >
                  {exportMessage.text}
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
