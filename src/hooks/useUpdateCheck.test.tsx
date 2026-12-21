import { ReactNode } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { check, Update } from "@tauri-apps/plugin-updater";
import { useUpdateCheck } from "./useUpdateCheck";
import { showSystemNotification } from "../utils/notification";
import { I18nProvider } from "../i18n/I18nContext";

vi.mock("@tauri-apps/api/app");
vi.mock("@tauri-apps/api/core");
vi.mock("@tauri-apps/api/event");
vi.mock("../utils/notification");
vi.mock("@tauri-apps/plugin-updater", () => ({
  check: vi.fn(),
  Update: vi.fn(),
}));

function wrapper({ children }: { children: ReactNode }) {
  return <I18nProvider>{children}</I18nProvider>;
}

// oxlint-disable-next-line typescript/no-explicit-any
type AnyEventHandler = (...args: any[]) => void;

function createMockUpdate(version: string): Update {
  return {
    available: true,
    currentVersion: "1.0.0",
    version,
    body: "Release notes",
    rawJson: {},
    downloadAndInstall: vi.fn().mockResolvedValue(undefined),
    download: vi.fn().mockResolvedValue(undefined),
    install: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as Update;
}

describe("useUpdateCheck", () => {
  let eventCallbacks: Map<string, AnyEventHandler>;

  beforeEach(() => {
    vi.clearAllMocks();
    eventCallbacks = new Map();

    vi.mocked(listen).mockImplementation(async (event, cb) => {
      eventCallbacks.set(event as string, cb as AnyEventHandler);
      return () => {};
    });

    vi.mocked(invoke).mockResolvedValue(undefined);
    vi.mocked(check).mockResolvedValue(null);
    vi.mocked(getVersion).mockResolvedValue("1.4.8");
    vi.mocked(showSystemNotification).mockResolvedValue(undefined);
    Object.defineProperty(window, "fetch", {
      writable: true,
      value: vi.fn().mockRejectedValue(new Error("Network error")),
    });
  });

  it("should initialize with null updateInfo", () => {
    const { result } = renderHook(() => useUpdateCheck(), { wrapper });
    expect(result.current.updateInfo).toBeNull();
  });

  it("should register listener for tray-check-updates event", async () => {
    renderHook(() => useUpdateCheck(), { wrapper });

    await waitFor(() => {
      expect(listen).toHaveBeenCalledWith(
        "tray-check-updates",
        expect.any(Function),
      );
    });
  });

  it("should set updateInfo when tray check finds an update", async () => {
    const mockUpdate = createMockUpdate("2.0.0");
    vi.mocked(check).mockResolvedValue(mockUpdate);
    vi.mocked(invoke).mockResolvedValue(false);

    const { result } = renderHook(() => useUpdateCheck(), { wrapper });

    await waitFor(() => {
      expect(eventCallbacks.has("tray-check-updates")).toBe(true);
    });

    await act(async () => {
      await eventCallbacks.get("tray-check-updates")!({
        payload: null,
      });
    });

    expect(result.current.updateInfo).not.toBeNull();
    expect(result.current.updateInfo?.version).toBe("2.0.0");
    expect(invoke).toHaveBeenCalledWith("show_main_window");
  });

  it("should show notification when tray check finds no update", async () => {
    vi.mocked(check).mockResolvedValue(null);

    renderHook(() => useUpdateCheck(), { wrapper });

    await waitFor(() => {
      expect(eventCallbacks.has("tray-check-updates")).toBe(true);
    });

    await act(async () => {
      await eventCallbacks.get("tray-check-updates")!({
        payload: null,
      });
    });

    expect(showSystemNotification).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalledWith("show_main_window");
  });

  it("should show notification when tray check errors", async () => {
    vi.mocked(check).mockRejectedValue(new Error("Network error"));

    renderHook(() => useUpdateCheck(), { wrapper });

    await waitFor(() => {
      expect(eventCallbacks.has("tray-check-updates")).toBe(true);
    });

    await act(async () => {
      await eventCallbacks.get("tray-check-updates")!({
        payload: null,
      });
    });

    expect(showSystemNotification).toHaveBeenCalledTimes(1);
  });

  it("should show no-update notification when plugin check fails but latest.json matches current version", async () => {
    vi.mocked(check).mockRejectedValue(new Error("TLS error"));
    vi.mocked(window.fetch).mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ version: "1.4.8" }),
    } as unknown as Awaited<ReturnType<typeof window.fetch>>);

    renderHook(() => useUpdateCheck(), { wrapper });

    await waitFor(() => {
      expect(eventCallbacks.has("tray-check-updates")).toBe(true);
    });

    await act(async () => {
      await eventCallbacks.get("tray-check-updates")!({
        payload: null,
      });
    });

    expect(showSystemNotification).toHaveBeenCalledWith(
      "Check for Updates",
      "Already up to date",
    );
    expect(invoke).not.toHaveBeenCalledWith("show_main_window");
  });

  it("should not set updateInfo when tray check finds ignored version", async () => {
    const mockUpdate = createMockUpdate("2.0.0");
    vi.mocked(check).mockResolvedValue(mockUpdate);
    vi.mocked(invoke).mockResolvedValue(true); // is_version_ignored = true

    const { result } = renderHook(() => useUpdateCheck(), { wrapper });

    await waitFor(() => {
      expect(eventCallbacks.has("tray-check-updates")).toBe(true);
    });

    await act(async () => {
      await eventCallbacks.get("tray-check-updates")!({
        payload: null,
      });
    });

    // For tray (manual) check with showNoUpdate=true, ignored version shows "no update" notification
    expect(result.current.updateInfo).toBeNull();
    expect(showSystemNotification).toHaveBeenCalledTimes(1);
  });

  it("shows the same active update for overlapping and repeated checks", async () => {
    const first = createMockUpdate("2.0.0");
    vi.mocked(check)
      .mockResolvedValueOnce(first)
      .mockResolvedValue(createMockUpdate("3.0.0"));
    const { result } = renderHook(() => useUpdateCheck(), { wrapper });
    const checkNow = eventCallbacks.get("tray-check-updates")!;
    await act(async () => {
      await Promise.all([checkNow(), checkNow()]);
    });
    expect(check).toHaveBeenCalledOnce();
    await act(async () => {
      await checkNow();
    });
    expect(result.current.updateInfo?.update).toBe(first);
    expect(check).toHaveBeenCalledOnce();
    expect(first.close).not.toHaveBeenCalled();
    act(() => result.current.dismissUpdate());
    await act(async () => {
      await checkNow();
    });
    expect(result.current.updateInfo?.version).toBe("3.0.0");
  });

  it("releases results that arrive after unmount", async () => {
    const update = createMockUpdate("2.0.0");
    vi.mocked(check).mockResolvedValueOnce(update);
    const { unmount } = renderHook(() => useUpdateCheck(), { wrapper });
    const checking = eventCallbacks.get("tray-check-updates")!();
    unmount();
    await checking;
    expect(update.close).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalledWith("show_main_window");
  });

  it("should allow clearing updateInfo via dismissUpdate()", async () => {
    const mockUpdate = createMockUpdate("2.0.0");
    vi.mocked(check).mockResolvedValue(mockUpdate);
    vi.mocked(invoke).mockResolvedValue(false);

    const { result } = renderHook(() => useUpdateCheck(), { wrapper });

    await waitFor(() => {
      expect(eventCallbacks.has("tray-check-updates")).toBe(true);
    });

    await act(async () => {
      await eventCallbacks.get("tray-check-updates")!({
        payload: null,
      });
    });

    expect(result.current.updateInfo).not.toBeNull();

    act(() => {
      result.current.dismissUpdate();
    });

    expect(result.current.updateInfo).toBeNull();
  });

  describe("auto-check on startup", () => {
    it("joins a startup check from the tray without losing the manual response", async () => {
      let finish!: (update: Update) => void;
      vi.mocked(check).mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      vi.useFakeTimers();
      try {
        const { result } = renderHook(() => useUpdateCheck(), { wrapper });
        await act(async () => {
          vi.advanceTimersByTime(60000);
          const manual = eventCallbacks.get("tray-check-updates")!();
          finish(createMockUpdate("2.0.0"));
          await manual;
        });
        expect(check).toHaveBeenCalledOnce();
        expect(result.current.updateInfo?.version).toBe("2.0.0");
        expect(invoke).toHaveBeenCalledWith("show_main_window");
      } finally {
        vi.useRealTimers();
      }
    });

    it("should auto-check after 60s and set updateInfo if update available", async () => {
      const mockUpdate = createMockUpdate("3.0.0");
      vi.mocked(check).mockResolvedValue(mockUpdate);
      vi.mocked(invoke).mockResolvedValue(false); // not ignored

      vi.useFakeTimers();
      const { result } = renderHook(() => useUpdateCheck(), { wrapper });

      expect(result.current.updateInfo).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60000);
      });

      expect(result.current.updateInfo).not.toBeNull();
      expect(result.current.updateInfo?.version).toBe("3.0.0");

      vi.useRealTimers();
    });

    it("should not set updateInfo if version is ignored", async () => {
      const mockUpdate = createMockUpdate("3.0.0");
      vi.mocked(check).mockResolvedValue(mockUpdate);
      vi.mocked(invoke).mockResolvedValue(true); // is_version_ignored = true

      vi.useFakeTimers();
      const { result } = renderHook(() => useUpdateCheck(), { wrapper });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60000);
      });

      expect(invoke).toHaveBeenCalledWith("is_version_ignored", {
        version: "3.0.0",
      });
      expect(result.current.updateInfo).toBeNull();
      expect(mockUpdate.close).toHaveBeenCalledOnce();
      // Silent auto-check should NOT show notification
      expect(showSystemNotification).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it("should not set updateInfo if no update available", async () => {
      vi.mocked(check).mockResolvedValue(null);

      vi.useFakeTimers();
      const { result } = renderHook(() => useUpdateCheck(), { wrapper });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60000);
      });

      expect(result.current.updateInfo).toBeNull();
      // Silent auto-check should NOT show notification
      expect(showSystemNotification).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it("should handle auto-check errors gracefully", async () => {
      const consoleSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});

      vi.mocked(check).mockRejectedValue(new Error("Network error"));

      vi.useFakeTimers();
      const { result } = renderHook(() => useUpdateCheck(), { wrapper });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60000);
      });

      expect(result.current.updateInfo).toBeNull();
      expect(consoleSpy).toHaveBeenCalledWith(
        "Failed to check for updates:",
        expect.any(Error),
      );
      // Silent auto-check should NOT show notification
      expect(showSystemNotification).not.toHaveBeenCalled();

      consoleSpy.mockRestore();
      vi.useRealTimers();
    });
  });

  describe("timeout fallback", () => {
    it("should show failure notification when check() hangs and times out", async () => {
      const consoleSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});

      // check() returns a promise that never resolves (simulating DNS hang)
      let complete!: (update: Update) => void;
      vi.mocked(check).mockReturnValue(
        new Promise((resolve) => {
          complete = resolve;
        }),
      );

      renderHook(() => useUpdateCheck(), { wrapper });

      await waitFor(() => {
        expect(eventCallbacks.has("tray-check-updates")).toBe(true);
      });

      // Switch to fake timers AFTER listener is registered
      vi.useFakeTimers();

      await act(async () => {
        eventCallbacks.get("tray-check-updates")!({ payload: null });
        // Advance past the 15s JS-level timeout
        await vi.advanceTimersByTimeAsync(15_000);
      });

      expect(consoleSpy).toHaveBeenCalledWith(
        "Failed to check for updates:",
        expect.objectContaining({
          message: expect.stringContaining("timed out"),
        }),
      );
      expect(showSystemNotification).toHaveBeenCalledTimes(1);

      const lateUpdate = createMockUpdate("2.0.0");
      await act(async () => {
        complete(lateUpdate);
      });
      expect(lateUpdate.close).toHaveBeenCalledOnce();
      consoleSpy.mockRestore();
      vi.useRealTimers();
    });

    it("should not time out when check() resolves quickly", async () => {
      vi.mocked(check).mockResolvedValue(null);

      renderHook(() => useUpdateCheck(), { wrapper });

      await waitFor(() => {
        expect(eventCallbacks.has("tray-check-updates")).toBe(true);
      });

      await act(async () => {
        await eventCallbacks.get("tray-check-updates")!({
          payload: null,
        });
      });

      // Should show "no update" notification, not "failed"
      expect(showSystemNotification).toHaveBeenCalledTimes(1);
    });
  });
});
