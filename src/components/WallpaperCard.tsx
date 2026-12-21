import { memo, useEffect, useState } from "react";
import { LocalWallpaper, getWallpaperFilePath } from "../types";
import { openUrl } from "@tauri-apps/plugin-opener";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useI18n } from "../i18n/I18nContext";
import { showSystemNotification } from "../utils/notification";
import { createSafeUnlisten } from "../utils/eventListener";
import { Modal } from "./Modal";
import styles from "./WallpaperCard.module.css";
import glassStyles from "../styles/liquid-glass.module.css";
import spinnerStyles from "../styles/spinner.module.css";

export interface WallpaperActionState {
  currentPath?: string;
  applyingPath?: string;
  failedPath?: string;
}

interface WallpaperCardProps extends WallpaperActionState {
  wallpaper: LocalWallpaper;
  onImageReady?: (url: string) => void;
  onSetWallpaper: (wallpaper: LocalWallpaper) => void;
  wallpaperDirectory: string;
}

type ImageState = "loading" | "waiting" | "retrying" | "ready" | "error";

export const WallpaperCard = memo(function WallpaperCard(
  props: WallpaperCardProps,
) {
  const { wallpaperDirectory, wallpaper } = props;
  const filePath = getWallpaperFilePath(
    wallpaperDirectory,
    wallpaper.end_date,
    wallpaper.file_name,
  );
  // Changing the market or directory invalidates all outstanding image requests.
  return <CardContent key={filePath} {...props} filePath={filePath} />;
});

function CardContent({
  wallpaper,
  onImageReady,
  onSetWallpaper,
  filePath,
  currentPath,
  applyingPath,
  failedPath,
}: WallpaperCardProps & { filePath: string }) {
  const { t } = useI18n();
  const [imageState, setImageState] = useState<ImageState>(
    filePath ? "loading" : "error",
  );
  const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState(false);
  const {
    title,
    copyright,
    copyright_link: link,
    end_date: date,
    file_name: fileName,
  } = wallpaper;
  const subtitle =
    copyright.match(/^([^(]+?)(?:\s*\([^)]*\))?$/)?.[1].trim() ?? copyright;
  const src = filePath && convertFileSrc(filePath);
  const imageUrl = revision ? `${src}?retry=${revision}` : src;
  const ready = imageState === "ready";
  const error = imageState === "error";
  const current =
    !!filePath &&
    (currentPath === filePath ||
      currentPath === filePath.replace(/\.jpg$/, "r.jpg") ||
      (wallpaper.legacy_file_name &&
        currentPath ===
          filePath.slice(0, filePath.lastIndexOf("/") + 1) +
            wallpaper.legacy_file_name));
  const applying = !!filePath && applyingPath === filePath;
  const failed = !!filePath && failedPath === filePath;

  // A list may arrive before the background download finishes. Bound the wait
  // when an event was missed (e.g. while this virtual row was unmounted).
  useEffect(() => {
    if (imageState !== "waiting") return;
    const timeout = window.setTimeout(() => setImageState("error"), 10000);
    return () => window.clearTimeout(timeout);
  }, [imageState]);

  useEffect(() => {
    const listeners = [
      listen<string>("image-downloaded", ({ payload }) => {
        if (payload !== (fileName ?? `${date}.jpg`)) return;
        setImageState("loading");
        setRevision((n) => n + 1);
      }),
      listen<string>("image-download-failed", ({ payload }) => {
        if (payload !== (fileName ?? `${date}.jpg`)) return;
        setImageState((state) => (state === "ready" ? state : "error"));
      }),
    ];
    return () => {
      for (const listener of listeners) {
        void listener
          .then((fn) => createSafeUnlisten(fn)())
          .catch((err) => console.warn("Image event cleanup failed", err));
      }
    };
  }, [date, fileName]);

  async function retry() {
    setImageState("retrying");
    try {
      await invoke("retry_wallpaper_download", { filePath });
      // A new download emits image-downloaded before this command resolves.
      // Only start the reload here if the file was already on disk.
      setRevision((n) => (n === revision ? n + 1 : n));
      setImageState((state) => (state === "retrying" ? "loading" : state));
    } catch {
      setImageState("error");
    }
  }

  async function openSource() {
    try {
      await openUrl(link);
    } catch (err) {
      console.error("Failed to open link:", err);
      await showSystemNotification(t("error"), String(err));
    }
  }

  const action =
    current && ready && !failed && !applying ? (
      <span className={glassStyles.imageControl} role="status">
        <svg
          aria-hidden="true"
          width="15"
          height="15"
          viewBox="0 0 16 16"
          fill="none"
        >
          <path
            d="m3 8 3 3 7-7"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        {t("currentWallpaper")}
      </span>
    ) : (
      <button
        className={glassStyles.imageControl}
        disabled={(!ready && !error) || !!applyingPath}
        aria-busy={applying}
        onClick={error ? retry : () => onSetWallpaper(wallpaper)}
      >
        {error
          ? t("retry")
          : !ready
            ? t("loading")
            : applying
              ? t("applyingWallpaper")
              : failed
                ? t("retryApply")
                : t("setWallpaper")}
      </button>
    );

  return (
    <div className={styles.cardShell}>
      <div className={styles.card}>
        <div className={styles.imageContainer}>
          {!ready && (
            <div className={styles.imagePlaceholder}>
              {error ? (
                <>
                  <p className={styles.placeholderErrorText}>
                    {t("imageLoadError")}
                  </p>
                  <p className={styles.placeholderHintText}>
                    {t("imageLoadErrorHint")}
                  </p>
                </>
              ) : (
                <div
                  className={spinnerStyles.spinner}
                  role="status"
                  aria-label={t("loading")}
                  data-testid="spinner"
                />
              )}
            </div>
          )}
          {imageUrl && !error && imageState !== "retrying" && (
            <button
              className={styles.previewButton}
              disabled={!ready}
              aria-label={`${t("previewWallpaper")} · ${title}`}
              onClick={() => setPreview(true)}
            >
              <img
                key={imageUrl}
                src={imageUrl}
                alt={title}
                className={styles.image}
                onLoad={() => {
                  setImageState("ready");
                  onImageReady?.(imageUrl);
                }}
                onError={() => {
                  // The backend failure can arrive before this initial load
                  // error, in the same React batch. Preserve its retry action.
                  setImageState((state) =>
                    state === "loading" && !revision ? "waiting" : "error",
                  );
                }}
              />
            </button>
          )}
          <div className={styles.actions}>{action}</div>
        </div>
        <div className={styles.info}>
          <h2 className={styles.title} title={title}>
            {title}
          </h2>
          {subtitle && (
            <p className={styles.subtitle} title={subtitle}>
              {subtitle}
            </p>
          )}
          {link && (
            <button
              className={styles.source}
              onClick={openSource}
              title={t("viewOnBing")}
              aria-label={`${t("viewOnBing")} · ${title}`}
            >
              <svg
                aria-hidden="true"
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M14 4h6v6m0-6L10 14M10 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-5" />
              </svg>
            </button>
          )}
        </div>
      </div>
      {preview && (
        <Modal title={title} onClose={() => setPreview(false)} size="preview">
          <img className={styles.previewImage} src={imageUrl} alt={title} />
          <div className={styles.previewFooter}>
            <p>{copyright}</p>
            {action}
          </div>
        </Modal>
      )}
    </div>
  );
}
