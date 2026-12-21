import { useState, useEffect, useRef } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { check, Update } from "@tauri-apps/plugin-updater";
import { closeUpdate } from "../utils/closeUpdate";
import { createSafeUnlisten } from "../utils/eventListener";
import { showSystemNotification } from "../utils/notification";
import { useI18n } from "../i18n/I18nContext";

interface UpdateInfo {
  version: string;
  body?: string;
  update: Update;
}

const CHECK_TIMEOUT_MS = 15_000;
const LATEST_JSON_URL =
  "https://github.com/qiyuey/bing-wallpaper-now/releases/latest/download/latest.json";

type ManualCheckFallbackResult = "no-update" | "update-available" | "unknown";

interface LatestJson {
  version?: string;
}

function parseVersion(version: string) {
  const [core, preRelease] = version.replace(/^v/i, "").split("-", 2);
  return {
    numbers: core.split(".").map((part) => Number.parseInt(part, 10) || 0),
    preRelease,
  };
}

function compareVersions(a: string, b: string): number {
  const parsedA = parseVersion(a);
  const parsedB = parseVersion(b);
  const maxLength = Math.max(parsedA.numbers.length, parsedB.numbers.length);

  for (let i = 0; i < maxLength; i += 1) {
    const diff = (parsedA.numbers[i] ?? 0) - (parsedB.numbers[i] ?? 0);
    if (diff !== 0) return diff;
  }

  if (parsedA.preRelease && !parsedB.preRelease) return -1;
  if (!parsedA.preRelease && parsedB.preRelease) return 1;
  if (!parsedA.preRelease && !parsedB.preRelease) return 0;
  return parsedA.preRelease.localeCompare(parsedB.preRelease);
}

async function findAvailableUpdate(): Promise<Update | null> {
  let expired = false;
  const update = await new Promise<Update | null>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      expired = true;
      reject(new Error(`Update check timed out after ${CHECK_TIMEOUT_MS}ms`));
    }, CHECK_TIMEOUT_MS);
    check({ timeout: 10000 })
      .then((result) => {
        if (expired && result) closeUpdate(result);
        else resolve(result);
      }, reject)
      .finally(() => window.clearTimeout(timer));
  });

  if (!update) return null;
  try {
    const ignored = await invoke<boolean>("is_version_ignored", {
      version: update.version,
    });
    if (!ignored) return update;
  } catch (err) {
    closeUpdate(update);
    throw err;
  }
  closeUpdate(update);
  return null;
}

async function checkLatestJsonFallback(): Promise<ManualCheckFallbackResult> {
  try {
    const [currentVersion, response] = await Promise.all([
      getVersion(),
      window.fetch(LATEST_JSON_URL, { cache: "no-store" }),
    ]);

    if (!response.ok) return "unknown";

    const latest = (await response.json()) as LatestJson;
    if (!latest.version) return "unknown";

    return compareVersions(latest.version, currentVersion) > 0
      ? "update-available"
      : "no-update";
  } catch (err) {
    console.error("Failed to check latest.json fallback:", err);
    return "unknown";
  }
}

export function useUpdateCheck() {
  const { t } = useI18n();
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  });

  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const active = useRef<Update | null>(null);

  // The dialog owns its native handle until dismissal, including while it is
  // installing. A second tray check should only bring that dialog to the front.
  const dismissUpdate = () => {
    active.current = null;
    setUpdateInfo(null);
  };

  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | undefined;
    let pending: Promise<void> | undefined;
    let manual = false;

    const performCheck = async () => {
      try {
        if (!active.current) {
          const update = await findAvailableUpdate();
          if (!mounted) {
            if (update) closeUpdate(update);
            return;
          }
          if (update) {
            active.current = update;
            setUpdateInfo({
              version: update.version,
              body: update.body,
              update,
            });
          }
        }

        if (!manual) return;
        if (active.current) {
          try {
            await invoke("show_main_window");
          } catch (err) {
            console.error("Failed to show main window for update:", err);
          }
        } else {
          const t = tRef.current;
          await showSystemNotification(
            t("checkForUpdates"),
            t("noUpdateAvailable"),
          );
        }
      } catch (err) {
        console.error("Failed to check for updates:", err);
        if (mounted && manual) {
          const fallbackResult = await checkLatestJsonFallback();
          if (!mounted) return;
          const t = tRef.current;
          await showSystemNotification(
            t("checkForUpdates"),
            t(
              fallbackResult === "no-update"
                ? "noUpdateAvailable"
                : "updateCheckFailed",
            ),
          );
        }
      }
    };

    // Coalesce the startup timer and repeated tray clicks. A manual request
    // joining a silent check still gets a visible response.
    const checkNow = (fromTray: boolean) => {
      if (!mounted) return;
      manual ||= fromTray;
      pending ??= performCheck().finally(() => {
        pending = undefined;
        manual = false;
      });
      return pending;
    };

    listen("tray-check-updates", () => checkNow(true))
      .then((fn) => {
        const safe = createSafeUnlisten(fn);
        if (mounted) unlisten = safe;
        else safe();
      })
      .catch((err) =>
        console.error("Failed to bind tray-check-updates event:", err),
      );

    const timeoutId = window.setTimeout(() => checkNow(false), 60000);
    return () => {
      mounted = false;
      window.clearTimeout(timeoutId);
      unlisten?.();
    };
  }, []);

  return { updateInfo, dismissUpdate };
}
