import { useState, useLayoutEffect, useRef } from "react";
import { useI18n } from "../i18n/I18nContext";
import { openUrl } from "@tauri-apps/plugin-opener";
import { invoke } from "@tauri-apps/api/core";
import type { Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { showSystemNotification } from "../utils/notification";
import { closeUpdate } from "../utils/closeUpdate";
import { cn } from "../utils/cn";
import { Modal } from "./Modal";
import styles from "./UpdateDialog.module.css";
import btnStyles from "../styles/buttons.module.css";

interface UpdateDialogProps {
  version: string;
  body?: string;
  update: Update;
  onClose: () => void;
  onIgnore?: () => void;
}

type Phase =
  | "ready"
  | "ignoring"
  | "downloading"
  | "installing"
  | "restarting"
  | "restartFailed";

function isLocked(phase: Phase) {
  return (
    phase === "installing" || phase === "restarting" || phase === "ignoring"
  );
}

export function UpdateDialog({
  version,
  update,
  onClose,
  onIgnore,
}: UpdateDialogProps) {
  const { t } = useI18n();
  const [phase, renderPhase] = useState<Phase>("ready");
  const phaseRef = useRef<Phase>("ready");
  // A native callback can resolve before React commits the next button state.
  const setPhase = (next: Phase) => {
    phaseRef.current = next;
    renderPhase(next);
  };
  const [percent, setPercent] = useState<number | null>(null);
  const [error, setError] = useState<{
    label: "downloadFailed" | "installFailed" | "restartFailed";
    details: string;
  } | null>(null);
  const cancelled = useRef(false);
  const downloading = phase === "downloading";
  const restartFailed = phase === "restartFailed";
  const locked = isLocked(phase);

  useLayoutEffect(() => {
    cancelled.current = false;
    return () => {
      if (cancelled.current) return;
      cancelled.current = true;
      if (phaseRef.current === "ready") {
        // StrictMode immediately remounts the same dialog in development.
        queueMicrotask(() => {
          if (cancelled.current) closeUpdate(update);
        });
      }
    };
  }, [update]);

  const handleClose = () => {
    const current = phaseRef.current;
    if (cancelled.current || isLocked(current)) return;
    cancelled.current = true;
    // Tauri cannot abort an in-flight download. Release its bytes once it settles.
    if (current === "ready") closeUpdate(update);
    onClose();
  };

  const handleViewRelease = async () => {
    try {
      await openUrl(
        `https://github.com/qiyuey/bing-wallpaper-now/releases/tag/${version}`,
      );
    } catch (err) {
      console.error("Failed to open release URL:", err);
      await showSystemNotification(t("error"), String(err));
    }
  };

  const restart = async () => {
    setPhase("restarting");
    setError(null);
    try {
      await relaunch();
    } catch (err) {
      setError({
        label: "restartFailed",
        details: err instanceof Error ? err.message : String(err),
      });
      setPhase("restartFailed");
    }
  };

  const handleDownloadAndInstall = async () => {
    if (phaseRef.current !== "ready" || cancelled.current) return;
    setPhase("downloading");
    setError(null);
    setPercent(null);
    let downloaded = 0;
    let contentLength: number | undefined;
    try {
      await update.download((event) => {
        if (cancelled.current) return;
        switch (event.event) {
          case "Started":
            contentLength = event.data.contentLength;
            setPercent(contentLength ? 0 : null);
            break;
          case "Progress":
            downloaded += event.data.chunkLength;
            if (contentLength)
              setPercent(
                Math.min(100, Math.round((downloaded / contentLength) * 100)),
              );
            break;
          case "Finished":
            setPercent(100);
            break;
        }
      });
    } catch (err) {
      if (!cancelled.current) {
        setError({
          label: "downloadFailed",
          details: err instanceof Error ? err.message : String(err),
        });
        setPhase("ready");
      }
      return;
    } finally {
      if (cancelled.current) closeUpdate(update);
    }

    // From install() onward the package can no longer be cancelled.
    if (cancelled.current) return;
    setPhase("installing");
    try {
      await update.install();
    } catch (err) {
      if (cancelled.current) closeUpdate(update);
      else {
        setError({
          label: "installFailed",
          details: err instanceof Error ? err.message : String(err),
        });
        setPhase("ready");
      }
      return;
    }
    closeUpdate(update);
    await restart();
  };

  const handleIgnore = async () => {
    if (phaseRef.current !== "ready" || cancelled.current) return;
    setPhase("ignoring");
    try {
      await invoke("add_ignored_update_version", { version });
      onIgnore?.();
    } catch (err) {
      console.error("Failed to ignore version:", err);
      await showSystemNotification(t("error"), String(err));
    } finally {
      closeUpdate(update);
      onClose();
    }
  };

  const statusText = downloading
    ? percent == null
      ? t("downloading")
      : t("downloadProgress").replace("{percent}", String(percent))
    : phase === "installing" || phase === "restarting"
      ? t(phase)
      : null;
  const secondaryButton = cn(
    btnStyles.btn,
    btnStyles.btnSecondary,
    btnStyles.btnSmall,
  );

  return (
    <Modal
      title={t("updateAvailable")}
      onClose={handleClose}
      closeDisabled={locked}
      size="large"
    >
      {(phase === "ready" || phase === "ignoring") && (
        <div className={styles.message}>
          <p>{t("updateAvailableMessage").replace("{version}", version)}</p>
        </div>
      )}

      {statusText && (
        <div className={styles.statusBlock} role="status">
          <p className={styles.statusText}>{statusText}</p>
          {downloading && (
            <div
              className={styles.progressTrack}
              role="progressbar"
              aria-label={t("downloading")}
              aria-valuenow={percent ?? undefined}
            >
              <div
                className={cn(
                  styles.progressFill,
                  percent == null && styles.progressFillIndeterminate,
                )}
                style={{ width: percent == null ? "40%" : `${percent}%` }}
              />
            </div>
          )}
        </div>
      )}

      {error && (
        <div role="alert" className={styles.errorBox}>
          <details>
            <summary>{t(error.label)}</summary>
            <p tabIndex={0}>{error.details}</p>
          </details>
        </div>
      )}

      {!locked && (
        <div className={styles.actions}>
          {downloading ? (
            <button
              onClick={handleClose}
              className={secondaryButton}
              type="button"
            >
              {t("cancelDownload")}
            </button>
          ) : (
            <>
              {!restartFailed && (
                <button
                  onClick={handleIgnore}
                  className={secondaryButton}
                  type="button"
                >
                  {t("ignoreThisVersion")}
                </button>
              )}
              <button
                onClick={handleViewRelease}
                className={secondaryButton}
                type="button"
              >
                {t("viewRelease")}
              </button>
              <button
                onClick={restartFailed ? restart : handleDownloadAndInstall}
                className={cn(
                  btnStyles.btn,
                  btnStyles.btnPrimary,
                  btnStyles.btnSmall,
                )}
                type="button"
              >
                {restartFailed ? t("retryRestart") : t("downloadAndInstall")}
              </button>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}
