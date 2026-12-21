import { useState, useEffect, useCallback, useId, useRef } from "react";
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
import { createSafeUnlisten } from "../utils/eventListener";
import { getSmallIconProps } from "../config/icons";
import { EVENTS } from "../config/ui";
import { cn } from "../utils/cn";
import { Modal } from "./Modal";
import { SegmentedControl } from "./SegmentedControl";
import styles from "./Settings.module.css";
import modalStyles from "../styles/modal.module.css";
import btnStyles from "../styles/buttons.module.css";

interface SettingsProps {
  onClose: () => void;
  version?: string;
  onLibraryChange?: () => void;
}

function formatEndDate(value: string | null): string | null {
  if (!value) return null;

  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (!match) return value;

  return `${match[1]}.${match[2]}.${match[3]}`;
}

function NotificationPreview() {
  const { t } = useI18n();
  const [state, setState] = useState<
    "idle" | "pending" | "sent" | { error: string }
  >("idle");
  const sent = state === "sent";
  const disabled = state === "pending" || sent;
  const error =
    typeof state === "object"
      ? `${t("testWallpaperNotificationError")} ${state.error}`.trim()
      : undefined;

  useEffect(() => {
    if (!sent) return;
    const timer = window.setTimeout(() => setState("idle"), 2500);
    return () => window.clearTimeout(timer);
  }, [sent]);

  const send = async () => {
    if (disabled) return;
    setState("pending");
    try {
      await invoke("send_test_wallpaper_notification");
      setState("sent");
    } catch (err) {
      setState({ error: err instanceof Error ? err.message : String(err) });
    }
  };

  const label = sent
    ? t("testWallpaperNotificationSent")
    : state === "pending"
      ? t("testingWallpaperNotification")
      : error
        ? t("retryWallpaperNotification")
        : t("testWallpaperNotification");

  return (
    <>
      <button
        type="button"
        onClick={send}
        className={cn(
          btnStyles.btn,
          btnStyles.btnLink,
          btnStyles.btnSmall,
          styles.inlineLinkButton,
        )}
        disabled={disabled}
        title={error}
      >
        {sent && (
          <svg
            {...getSmallIconProps()}
            aria-hidden="true"
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m3 8 3 3 7-7" />
          </svg>
        )}
        {label}
      </button>
      <span role="status" className={styles.notificationFeedback}>
        {error ?? (sent ? label : "")}
      </span>
    </>
  );
}

export function Settings({ onClose, version, onLibraryChange }: SettingsProps) {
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

  const [transfer, setTransfer] = useState<"import" | "export" | null>(null);
  const [transferMessage, setTransferMessage] =
    useState<TransferMessage | null>(null);
  const marketRef = useRef<HTMLSelectElement>(null);
  const marketHintId = useId();
  const notificationId = useId();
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
      if (field === "language" && typeof value === "string") {
        await setLanguage(value as "auto" | "zh-CN" | "en-US");
      }
      // 后台调度器负责同步，前端切换到当前市场和目录的本地缓存。
      if (field === "save_directory" || field === "mkt") {
        setTransferMessage(null);
        onLibraryChange?.();
        await Promise.all([fetchWallpaperDataStats(), fetchMarketStatus()]);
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
      await invoke("open_wallpaper_directory");
    } catch (err) {
      console.error("Failed to open folder:", err);
      await showSystemNotification(
        t("folderError"),
        `${t("folderError")}: ${String(err)}`,
      );
    }
  };

  const handleTransfer = async (
    action: "import" | "export",
    translations: TransferTranslations,
  ) => {
    if (transfer) return;
    setTransfer(action);
    setTransferMessage(null);
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: translations.selectDirectory,
      });
      if (!selected || typeof selected !== "string") return;

      const result =
        action === "import"
          ? await invoke<TransferResult>("import_wallpapers", {
              sourceDir: selected,
            })
          : await invoke<TransferResult>("export_wallpapers", {
              targetDir: selected,
            });
      const message = buildTransferMessage(
        result,
        translations,
        t("warningSeparator"),
      );
      // A partially copied archive needs attention even if the command resolved.
      setTransferMessage(
        result.images_failed || result.metadata_skipped
          ? { ...message, type: "error" }
          : message,
      );
      if (action === "import") await fetchWallpaperDataStats();
    } catch (err) {
      setTransferMessage(buildTransferErrorMessage(err, translations));
    } finally {
      setTransfer(null);
    }
  };

  const handleImport = () =>
    handleTransfer("import", {
      selectDirectory: t("importSelectDirectory"),
      success: t("importSuccess"),
      alreadyUpToDate: t("importAlreadyUpToDate"),
      metadataSkipped: t("importMetadataSkipped"),
      imagesFailed: t("importImagesFailed"),
      notDirectory: t("transferNotDirectory"),
      sameDirectory: t("importSameDirectory"),
      noData: t("importNoData"),
      error: t("importError"),
    });

  const handleExport = () =>
    handleTransfer("export", {
      selectDirectory: t("exportSelectDirectory"),
      success: t("exportSuccess"),
      alreadyUpToDate: t("exportAlreadyUpToDate"),
      metadataSkipped: t("exportMetadataSkipped"),
      imagesFailed: t("exportImagesFailed"),
      notDirectory: t("transferNotDirectory"),
      sameDirectory: t("exportSameDirectory"),
      noData: t("exportNoData"),
      error: t("exportError"),
    });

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

  return (
    <Modal
      title={t("settingsTitle")}
      subtitle={version && <span className={styles.version}>v{version}</span>}
      onClose={onClose}
    >
      {loading && !settings ? (
        <div className={modalStyles.loading}>{t("settingsLoading")}</div>
      ) : (
        <>
          <section className={styles.settingsGroup}>
            <h3 className={styles.groupTitle}>{t("settingsGroupGeneral")}</h3>
            <label className={styles.settingRow}>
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
            </label>
            <label className={styles.settingRow}>
              <span className={styles.label}>{t("autoUpdate")}</span>
              <input
                className={styles.switch}
                type="checkbox"
                aria-label={t("autoUpdate")}
                checked={settings?.auto_update ?? true}
                onChange={(e) => handleChange("auto_update", e.target.checked)}
              />
            </label>
            <div className={styles.settingRow}>
              <div className={styles.settingLabelActions}>
                <label className={styles.label} htmlFor={notificationId}>
                  {t("newWallpaperNotification")}
                </label>
                <NotificationPreview />
              </div>
              <input
                className={styles.switch}
                type="checkbox"
                id={notificationId}
                checked={settings?.new_wallpaper_notification ?? false}
                onChange={(e) =>
                  handleChange("new_wallpaper_notification", e.target.checked)
                }
              />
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
                  label={t("theme")}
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
                  label={t("language")}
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
                    aria-label={t("market")}
                    aria-describedby={marketHintId}
                    ref={marketRef}
                    onChange={(e) => handleChange("mkt", e.target.value)}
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
              {marketStatus?.is_mismatch && !dismissed ? (
                <div className={styles.mktWarning}>
                  <span id={marketHintId} role="status">
                    {t("marketMismatchWarning")
                      .replace("{actualMkt}", marketStatus.effective_mkt)
                      .replace("{requestedMkt}", marketStatus.requested_mkt)}
                  </span>
                  <button
                    type="button"
                    className={styles.btnDismiss}
                    onClick={() => {
                      setDismissed(true);
                      marketRef.current?.focus();
                    }}
                    aria-label={t("dismissMarketMismatch")}
                  >
                    ×
                  </button>
                </div>
              ) : (
                <div id={marketHintId} className={styles.hint}>
                  {t("marketHint")}
                </div>
              )}
            </div>
            <div className={styles.settingBlock}>
              <div className={styles.settingRow}>
                <span className={styles.label}>{t("saveDirectory")}</span>
                <div className={styles.inlineActions}>
                  {settings?.save_directory &&
                    settings.save_directory !== defaultDir && (
                      <button
                        onClick={() => handleChange("save_directory", null)}
                        className={cn(
                          btnStyles.btn,
                          btnStyles.btnLink,
                          btnStyles.btnSmall,
                          styles.restoreButton,
                        )}
                        type="button"
                      >
                        {t("restoreDefault")}
                      </button>
                    )}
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
                    disabled={transfer !== null}
                    aria-busy={transfer === "import"}
                  >
                    {transfer === "import"
                      ? t("importInProgress")
                      : t("importAction")}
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
                    disabled={transfer !== null}
                    aria-busy={transfer === "export"}
                  >
                    {transfer === "export"
                      ? t("exportInProgress")
                      : t("exportAction")}
                  </button>
                </div>
              </div>
              {transferMessage ? (
                <div className={cn(styles.dirInfo, styles.transferResult)}>
                  <span
                    role={transferMessage.type === "error" ? "alert" : "status"}
                    title={transferMessage.text}
                    tabIndex={0}
                  >
                    {transferMessage.text}
                  </span>
                  <button
                    type="button"
                    className={styles.btnDismiss}
                    onClick={() => setTransferMessage(null)}
                    aria-label={t("showDataStats")}
                  >
                    ×
                  </button>
                </div>
              ) : (
                <div className={styles.dirInfo} title={dataStatsText}>
                  {dataStatsText}
                </div>
              )}
            </div>
          </section>
        </>
      )}
    </Modal>
  );
}
