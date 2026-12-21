import type { Page } from "@playwright/test";
import type { AppSettings, MarketStatus } from "../../src/types";
import type {
  RepairProgress,
  RepairResult,
  TransferResult,
} from "../../src/utils/transferHelpers";

export interface TauriCall {
  cmd: string;
  args: unknown;
}

interface TauriMockOptions {
  language?: "zh-CN" | "en-US";
  emptyLibrary?: boolean;
  missingImages?: string[];
  exportFailures?: number;
  updateVersion?: string;
  failOnce?: Record<string, string>;
  hold?: string;
}

interface TauriControls {
  calls: TauriCall[];
  emit: (
    event: string,
    payload?: string | MarketStatus | RepairProgress,
  ) => void;
  finish: () => void;
}

export async function installTauriMock(
  page: Page,
  options: TauriMockOptions = {},
) {
  await page.addInitScript((options) => {
    type TauriEvent = {
      id: number;
      event: string;
      payload: unknown;
    };

    type Callback = (payload: unknown) => void;

    interface E2EState extends TauriControls {
      events: TauriEvent[];
      notifications: Array<{ title: string; body?: string }>;
    }

    interface TauriInternals {
      transformCallback: (callback: Callback, once?: boolean) => number;
      unregisterCallback: (id: number) => void;
      runCallback: (id: number, payload: unknown) => void;
      invoke: (cmd: string, args?: unknown) => Promise<unknown>;
      convertFileSrc: (filePath: string) => string;
    }

    interface TauriEventInternals {
      unregisterListener: (event: string, eventId: number) => void;
    }

    const e2eState: E2EState = {
      calls: [],
      events: [],
      notifications: [],
      emit,
      finish() {
        if (!resume) throw new Error("No pending Tauri command");
        resume();
        resume = undefined;
      },
    };

    let nextCallbackId = 1;
    let nextEventId = 1;
    let nextResourceId = 1;
    let resume: (() => void) | undefined;
    let empty = options.emptyLibrary ?? false;
    let currentPath: string | null = null;
    let actualMarket: string | undefined;
    const missingImages = new Set(options.missingImages);
    // This mock store survives a webview reload but is isolated to this test.
    const settingsKey = "bwn.e2e.settings";
    let settings: AppSettings = {
      auto_update: true,
      new_wallpaper_notification: false,
      save_directory: null,
      launch_at_startup: false,
      theme: "system",
      language: options.language ?? "en-US",
      resolved_language: options.language ?? "en-US",
      mkt: "zh-CN",
      ...JSON.parse(sessionStorage.getItem(settingsKey) ?? "{}"),
    };
    const callbacks = new Map<number, { callback: Callback; once: boolean }>();
    const eventCallbacks = new Map<
      number,
      { event: string; callbackId: number }
    >();

    function makeWallpaperSvg(filePath: string) {
      const label = filePath.includes("20260707") ? "E2E Desert" : "E2E Alpine";
      const accent = filePath.includes("20260707") ? "#c8833f" : "#2d8a8a";
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675">
        <defs>
          <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stop-color="#17324d"/>
            <stop offset="0.55" stop-color="${accent}"/>
            <stop offset="1" stop-color="#f2d096"/>
          </linearGradient>
        </defs>
        <rect width="1200" height="675" fill="url(#g)"/>
        <circle cx="930" cy="170" r="88" fill="#f6d36d" opacity="0.9"/>
        <path d="M0 500 L250 330 L430 485 L610 265 L815 505 L1010 360 L1200 505 L1200 675 L0 675 Z" fill="#0d2233" opacity="0.78"/>
        <path d="M0 575 C220 530 410 650 655 575 C860 512 1015 600 1200 548 L1200 675 L0 675 Z" fill="#faf6e9" opacity="0.82"/>
        <text x="64" y="108" font-family="Arial, sans-serif" font-size="48" font-weight="700" fill="#ffffff">${label}</text>
      </svg>`;

      // Keep any ?retry= suffix out of the inline SVG payload.
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}#`;
    }

    function resolveLanguage(language: string) {
      return language === "zh-CN" ? "zh-CN" : "en-US";
    }

    function record(cmd: string, args: unknown) {
      e2eState.calls.push({ cmd, args: args ?? null });
    }

    function runStoredCallback(id: number, payload: unknown) {
      const entry = callbacks.get(id);
      if (!entry) return;

      entry.callback(payload);
      if (entry.once) {
        callbacks.delete(id);
      }
    }

    function emit(event: string, payload?: unknown) {
      if (event === "image-downloaded" && typeof payload === "string")
        missingImages.delete(payload);
      if (event === "current-wallpaper-changed" && typeof payload === "string")
        currentPath = payload;
      if (event === "mkt-status-changed")
        actualMarket = (payload as MarketStatus).effective_mkt;
      e2eState.events.push({ id: nextEventId++, event, payload });
      for (const [id, listener] of eventCallbacks) {
        if (listener.event === event) {
          runStoredCallback(listener.callbackId, { id, event, payload });
        }
      }
    }

    async function invoke(cmd: string, args?: unknown): Promise<unknown> {
      record(cmd, args);

      const error = options.failOnce?.[cmd];
      if (error) {
        delete options.failOnce?.[cmd];
        throw error;
      }

      if (cmd === "plugin:updater|download") {
        const { onEvent } = args as { onEvent: { onmessage: Callback } };
        onEvent.onmessage({ event: "Started", data: { contentLength: 200 } });
        onEvent.onmessage({ event: "Progress", data: { chunkLength: 80 } });
      }
      if (cmd === options.hold) {
        options.hold = undefined;
        await new Promise<void>((resolve) => {
          resume = resolve;
        });
      }

      switch (cmd) {
        case "get_settings":
          return Promise.resolve({ ...settings });
        case "update_settings": {
          const newSettings = (
            args as { newSettings?: Partial<typeof settings> }
          )?.newSettings;
          if (newSettings) {
            if (newSettings.mkt && newSettings.mkt !== settings.mkt)
              actualMarket = undefined;
            settings = {
              ...settings,
              ...newSettings,
              resolved_language: resolveLanguage(
                newSettings.language ?? settings.language,
              ),
            };
            sessionStorage.setItem(settingsKey, JSON.stringify(settings));
          }
          return Promise.resolve(null);
        }
        case "get_local_wallpapers":
          if (empty) return [];
          return Promise.resolve([
            {
              t: "E2E Alpine Lake",
              c: "Alpine lake in the Dolomites (Italy)",
              l: "https://www.bing.com/search?q=e2e-alpine-lake",
              d: "20260708",
              file_name: `20260708_${actualMarket ?? settings.mkt}_1234567890abcdef.jpg`,
              u: "/th?id=OHR.E2EAlpine",
            },
            {
              t: "E2E Desert Dunes",
              c: "Desert dunes at sunrise (Namibia)",
              l: "https://www.bing.com/search?q=e2e-desert-dunes",
              d: "20260707",
              u: "/th?id=OHR.E2EDesert",
            },
          ]);
        case "get_wallpaper_directory":
          return Promise.resolve(
            settings.save_directory ?? "/tmp/bing-wallpaper-now-e2e",
          );
        case "get_default_wallpaper_directory":
          return Promise.resolve("/tmp/bing-wallpaper-now-e2e");
        case "get_current_wallpaper_path":
          return currentPath;
        case "get_last_update_time":
          return empty ? null : "2026-07-08 15:00:00";
        case "get_update_in_progress":
          return Promise.resolve(false);
        case "get_market_status":
          return Promise.resolve({
            requested_mkt: settings.mkt,
            effective_mkt: actualMarket ?? settings.mkt,
            is_mismatch:
              actualMarket !== undefined && actualMarket !== settings.mkt,
          });
        case "get_supported_mkts":
          return Promise.resolve([
            {
              region: "asia_pacific",
              markets: [
                { code: "zh-CN", label: "China" },
                { code: "ja-JP", label: "Japan" },
              ],
            },
            {
              region: "americas",
              markets: [{ code: "en-US", label: "United States" }],
            },
          ]);
        case "get_wallpaper_data_stats":
          return Promise.resolve({
            count: empty ? 0 : 2,
            earliest_end_date: empty ? null : "20260707",
            latest_end_date: empty ? null : "20260708",
          });
        case "get_screen_orientations":
          return Promise.resolve([
            {
              screen_index: 0,
              is_portrait: false,
              width: 1280,
              height: 800,
            },
          ]);
        case "force_update":
          empty = false;
          return null;
        case "set_desktop_wallpaper":
          currentPath = (args as { filePath: string }).filePath;
          return null;
        case "retry_wallpaper_download": {
          const { filePath } = args as { filePath: string };
          const fileName = filePath.slice(filePath.lastIndexOf("/") + 1);
          if (missingImages.has(fileName)) emit("image-downloaded", fileName);
          return null;
        }
        case "repair_wallpapers": {
          const missing = [...missingImages];
          for (const name of missing) emit("image-downloaded", name);
          emit("wallpaper-updated", { reloadOnly: true });
          return {
            images_recovered: missing.length,
            duplicates_removed: 0,
            unresolved: 0,
            images_failed: 0,
          } satisfies RepairResult;
        }
        case "import_wallpapers":
        case "export_wallpapers": {
          const importing = cmd === "import_wallpapers";
          const added = importing && !empty ? 0 : 2;
          const failed = importing ? 0 : (options.exportFailures ?? 0);
          if (importing) {
            empty = false;
            emit("wallpaper-updated");
          }
          return {
            metadata_new: added,
            metadata_updated: 0,
            metadata_skipped: 0,
            images_copied: added - failed,
            images_skipped: 2 - added,
            images_failed: failed,
            mkt_count: 1,
          } satisfies TransferResult;
        }
        case "send_test_wallpaper_notification":
        case "show_system_notification":
        case "open_wallpaper_directory":
        case "show_main_window":
        case "mark_frontend_ready":
        case "report_frontend_error":
        case "add_ignored_update_version":
        case "plugin:resources|close":
        case "plugin:updater|install":
        case "plugin:opener|open_path":
        case "plugin:opener|open_url":
        case "plugin:dialog|message":
        case "plugin:process|restart":
          return Promise.resolve(null);
        case "is_version_ignored":
        case "plugin:notification|is_permission_granted":
          return Promise.resolve(false);
        case "plugin:dialog|open":
          return Promise.resolve("/tmp/selected-wallpapers");
        case "plugin:updater|check":
          return options.updateVersion
            ? {
                rid: nextResourceId++,
                currentVersion: "1.5.3",
                version: options.updateVersion,
              }
            : null;
        case "plugin:updater|download": {
          const { onEvent } = args as { onEvent: { onmessage: Callback } };
          onEvent.onmessage({ event: "Finished" });
          return nextResourceId++;
        }
        case "plugin:app|version":
          return Promise.resolve("1.5.3");
        case "plugin:event|listen": {
          const eventId = nextEventId;
          nextEventId += 1;
          const listenArgs = args as { event?: string; handler?: number };
          eventCallbacks.set(eventId, {
            event: listenArgs.event ?? "unknown",
            callbackId: listenArgs.handler ?? -1,
          });
          return Promise.resolve(eventId);
        }
        case "plugin:event|unlisten": {
          const eventId = (args as { eventId?: number })?.eventId;
          if (typeof eventId === "number") {
            eventCallbacks.delete(eventId);
          }
          return Promise.resolve(null);
        }
        case "plugin:event|emit":
        case "plugin:event|emit_to": {
          const event = (args as { event?: string })?.event ?? "unknown";
          const payload = (args as { payload?: unknown })?.payload;
          emit(event, payload);
          return Promise.resolve(null);
        }
        default:
          throw new Error(`Unhandled Tauri E2E command: ${cmd}`);
      }
    }

    const internals: TauriInternals = {
      transformCallback(callback, once = false) {
        const id = nextCallbackId;
        nextCallbackId += 1;
        callbacks.set(id, { callback, once });
        return id;
      },
      unregisterCallback(id) {
        callbacks.delete(id);
      },
      runCallback(id, payload) {
        runStoredCallback(id, payload);
      },
      invoke,
      convertFileSrc(filePath) {
        if (missingImages.has(filePath.slice(filePath.lastIndexOf("/") + 1)))
          return "data:image/jpeg;base64,AA==";
        return makeWallpaperSvg(filePath);
      },
    };

    const eventInternals: TauriEventInternals = {
      unregisterListener(_event, eventId) {
        eventCallbacks.delete(eventId);
      },
    };

    Object.defineProperty(window, "__BWN_E2E__", {
      configurable: true,
      value: e2eState,
    });
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: internals,
    });
    Object.defineProperty(window, "__TAURI_EVENT_PLUGIN_INTERNALS__", {
      configurable: true,
      value: eventInternals,
    });

    class MockNotification {
      static permission = "granted";

      static requestPermission() {
        return Promise.resolve("granted");
      }

      title: string;
      body?: string;

      constructor(title: string, options?: NotificationOptions) {
        this.title = title;
        this.body = options?.body;
        e2eState.notifications.push({ title, body: options?.body });
      }
    }

    try {
      Object.defineProperty(window, "Notification", {
        configurable: true,
        value: MockNotification,
      });
    } catch {
      // Browser notification availability is not relevant for these tests.
    }
  }, options);
}

export async function getTauriCalls(page: Page): Promise<TauriCall[]> {
  return page.evaluate(() => window.__BWN_E2E__?.calls ?? []);
}

export async function emitTauriEvent(
  page: Page,
  event: string,
  payload?: string | MarketStatus | RepairProgress,
) {
  await page.evaluate(
    ({ event, payload }) => window.__BWN_E2E__!.emit(event, payload),
    { event, payload },
  );
}

export async function finishTauriCommand(page: Page) {
  await page.evaluate(() => window.__BWN_E2E__!.finish());
}

declare global {
  interface Window {
    __BWN_E2E__?: TauriControls;
  }
}
