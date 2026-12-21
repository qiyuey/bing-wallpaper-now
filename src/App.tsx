import {
  useState,
  useEffect,
  useCallback,
  useMemo,
  type CSSProperties,
} from "react";
import { useBingWallpapers } from "./hooks/useBingWallpapers";
import { WallpaperGrid } from "./components/WallpaperGrid";
import { Settings } from "./components/Settings";
import { About } from "./components/About";
import { UpdateDialog } from "./components/UpdateDialog";
import { showSystemNotification } from "./utils/notification";
import { LocalWallpaper, getWallpaperFilePath } from "./types";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { version } from "../package.json";
import { getStandardIconProps } from "./config/icons";
import { useI18n } from "./i18n/I18nContext";
import { useUpdateCheck } from "./hooks/useUpdateCheck";
import { useTrayEvents } from "./hooks/useTrayEvents";
import { cn } from "./utils/cn";
import { createSafeUnlisten } from "./utils/eventListener";
import styles from "./App.module.css";
import btnStyles from "./styles/buttons.module.css";
import glassStyles from "./styles/liquid-glass.module.css";

function toAssetPath(filePath: string): string {
  return filePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/\/\?\//, "");
}

function toAssetUrl(filePath: string): string | null {
  const normalizedPath = toAssetPath(filePath);
  if (!normalizedPath) return null;

  return convertFileSrc(normalizedPath);
}

function App() {
  const {
    localWallpapers,
    wallpaperDirectory,
    loading,
    error,
    reloadLibrary,
    setDesktopWallpaper,
    forceUpdate,
    lastUpdateTime,
    effectiveMktLabel,
  } = useBingWallpapers();

  const { t } = useI18n();
  const [showSettings, setShowSettings] = useState(false);
  const [showAbout, setShowAbout] = useState(false);
  const [applyingPath, setApplyingPath] = useState("");
  const [failedPath, setFailedPath] = useState("");
  const [currentWallpaperPath, setCurrentWallpaperPath] = useState<string>("");
  const [desktopImageUrl, setDesktopImageUrl] = useState<string | null>(null);
  const [firstImageUrl, setFirstImageUrl] = useState<string | null>(null);
  const { updateInfo, dismissUpdate } = useUpdateCheck();

  // The desktop can be outside the gallery. For the gallery fallback, reuse
  // the first card's loaded URL, including its download/retry revision.
  useEffect(() => {
    const desktopUrl = toAssetUrl(currentWallpaperPath);
    if (!desktopUrl) return;

    const image = new window.Image();
    image.onload = () => setDesktopImageUrl(desktopUrl);
    image.onerror = () => {
      console.error("Failed to preload ambient background:", desktopUrl);
    };
    image.src = desktopUrl;

    return () => {
      image.onload = null;
      image.onerror = null;
    };
  }, [currentWallpaperPath]);

  const ambientBackgroundUrl =
    (currentWallpaperPath && desktopImageUrl) ||
    (localWallpapers.length ? firstImageUrl : null);
  const ambientBgStyle = useMemo(() => {
    if (!ambientBackgroundUrl) return undefined;
    return {
      "--ambient-bg": `url("${ambientBackgroundUrl}")`,
    } as CSSProperties;
  }, [ambientBackgroundUrl]);

  const refreshCurrentWallpaperPath = useCallback(async () => {
    try {
      const path = await invoke<string | null>("get_current_wallpaper_path");
      setCurrentWallpaperPath(typeof path === "string" ? path : "");
    } catch (err) {
      console.error("Failed to get current wallpaper path:", err);
    }
  }, []);

  useEffect(() => {
    void refreshCurrentWallpaperPath();
    window.addEventListener("focus", refreshCurrentWallpaperPath);
    return () =>
      window.removeEventListener("focus", refreshCurrentWallpaperPath);
  }, [refreshCurrentWallpaperPath]);

  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | undefined;

    (async () => {
      try {
        const unlistenFn = await listen<string>(
          "current-wallpaper-changed",
          (event) => {
            if (mounted && event.payload) {
              setCurrentWallpaperPath(event.payload);
            }
          },
        );
        const safeUnlisten = createSafeUnlisten(unlistenFn);

        if (mounted) {
          unlisten = safeUnlisten;
        } else {
          safeUnlisten();
        }
      } catch (err) {
        console.error("Failed to bind current-wallpaper-changed event:", err);
      }
    })();

    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);

  // 打开下载目录
  const handleOpenFolder = useCallback(async () => {
    try {
      await invoke("open_wallpaper_directory");
    } catch (err) {
      console.error("Failed to open folder:", err);
      await showSystemNotification(
        t("folderError"),
        `${t("folderError")}: ${String(err)}`,
      );
    }
  }, [t]);

  useTrayEvents({
    onOpenSettings: () => setShowSettings(true),
    onOpenAbout: () => setShowAbout(true),
    onOpenFolder: handleOpenFolder,
  });

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        if (!document.querySelector("dialog[open]")) setShowSettings(true);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const handleSetWallpaper = async (wallpaper: LocalWallpaper) => {
    if (applyingPath) return;
    const filePath = getWallpaperFilePath(
      wallpaperDirectory,
      wallpaper.end_date,
      wallpaper.file_name,
    );
    setFailedPath("");
    setApplyingPath(filePath);
    try {
      if (!filePath) throw new Error(t("wallpaperDirectoryError"));
      await setDesktopWallpaper(filePath);
      setCurrentWallpaperPath(filePath);
    } catch (err) {
      setFailedPath(filePath);
      await showSystemNotification(t("wallpaperError"), String(err));
      return;
    } finally {
      setApplyingPath("");
    }
    await showSystemNotification(t("setWallpaper"), t("wallpaperSetSuccess"));
  };

  const handleRefresh = async () => {
    try {
      await forceUpdate(true);
      await refreshCurrentWallpaperPath();
    } catch (err) {
      console.error("Force update failed:", err);
      await showSystemNotification(t("refreshFailed"), String(err));
    }
  };

  const handleLibraryChange = () => {
    setFailedPath("");
    setFirstImageUrl(null);
    reloadLibrary();
  };

  return (
    <div className={styles.app} style={ambientBgStyle}>
      <header
        className={cn(
          styles.appHeader,
          glassStyles.liquidGlass,
          glassStyles.nav,
        )}
      >
        <div className={styles.titleGroup}>
          <h1 className={styles.appTitle}>
            <span className={styles.appTitleMain}>{t("appTitle")}</span>
            <span className={styles.appTitleAccent}>{t("appSubtitle")}</span>
          </h1>
          {lastUpdateTime && (
            <div className={styles.lastUpdate}>
              {t("lastUpdate")}: {lastUpdateTime}
              {effectiveMktLabel && (
                <>
                  {" · "}
                  {t("currentMarket")}: {effectiveMktLabel}
                </>
              )}
            </div>
          )}
        </div>
        <div className={styles.headerActions}>
          <button
            onClick={handleRefresh}
            disabled={loading}
            aria-busy={loading}
            className={cn(btnStyles.btn, btnStyles.btnIcon)}
            aria-label={t("refresh")}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              {...getStandardIconProps()}
              fill="none"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M21 2v6h-6M3 12a9 9 0 0 1 15-6.7L21 8M3 22v-6h6M21 12a9 9 0 0 1-15 6.7L3 16" />
            </svg>
            <span className={btnStyles.btnTooltip}>{t("refresh")}</span>
          </button>
          <button
            onClick={() => setShowSettings(true)}
            className={cn(btnStyles.btn, btnStyles.btnIcon)}
            aria-label={t("settings")}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              {...getStandardIconProps()}
              fill="none"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="3" />
              <path d="M9.5 3.5 10 2h4l.5 1.5a2.5 2.5 0 0 0 3.1 1.8l1.6-.3 2 3.5-1.1 1.2a3.1 3.1 0 0 0 0 4.6l1.1 1.2-2 3.5-1.6-.3a2.5 2.5 0 0 0-3.1 1.8L14 22h-4l-.5-1.5a2.5 2.5 0 0 0-3.1-1.8l-1.6.3-2-3.5 1.1-1.2a3.1 3.1 0 0 0 0-4.6L2.8 8.5l2-3.5 1.6.3a2.5 2.5 0 0 0 3.1-1.8Z" />
            </svg>
            <span className={btnStyles.btnTooltip}>{t("settings")}</span>
          </button>
        </div>
      </header>

      {error && (
        <div role="alert" className={styles.errorMessage}>
          {error}
        </div>
      )}

      <main className={styles.appMain}>
        <WallpaperGrid
          wallpapers={localWallpapers}
          onFirstImageReady={setFirstImageUrl}
          onSetWallpaper={handleSetWallpaper}
          loading={loading}
          onRefresh={handleRefresh}
          applyingPath={applyingPath}
          failedPath={failedPath}
          currentPath={toAssetPath(currentWallpaperPath)}
          wallpaperDirectory={wallpaperDirectory}
        />
      </main>

      {showSettings && (
        <Settings
          onClose={() => setShowSettings(false)}
          version={version}
          onLibraryChange={handleLibraryChange}
        />
      )}

      {showAbout && (
        <About onClose={() => setShowAbout(false)} version={version} />
      )}

      {updateInfo && (
        <UpdateDialog
          version={updateInfo.version}
          body={updateInfo.body}
          update={updateInfo.update}
          onClose={dismissUpdate}
        />
      )}
    </div>
  );
}

export default App;
