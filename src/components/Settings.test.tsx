import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, screen, fireEvent, waitFor } from "@testing-library/react";
import { renderWithI18n } from "../test/test-utils";
import { Settings } from "./Settings";
import { ThemeProvider } from "../contexts/ThemeContext";
import * as dialog from "@tauri-apps/plugin-dialog";
import * as useSettingsModule from "../hooks/useSettings";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AppSettings } from "../types";
import type { RepairResult } from "../utils/transferHelpers";

vi.mock("@tauri-apps/api/core");
vi.mock("@tauri-apps/plugin-dialog");

// Helper to render with ThemeProvider and I18nProvider
const renderWithTheme = (component: React.ReactElement) => {
  return renderWithI18n(<ThemeProvider>{component}</ThemeProvider>);
};

// 定义函数类型
type UpdateSettingsFn = (newSettings: AppSettings) => Promise<void>;
type GetDefaultDirectoryFn = () => Promise<string | null>;

describe("Settings", () => {
  const mockOnClose = vi.fn();
  // 按照正确的方式声明 mock 变量
  const mockUpdateSettings = vi.fn<UpdateSettingsFn>();
  const mockGetDefaultDirectory = vi.fn<GetDefaultDirectoryFn>();

  const mockSettings = {
    auto_update: true,
    new_wallpaper_notification: false,
    save_directory: null,
    launch_at_startup: false,
    theme: "system" as const,
    language: "zh-CN" as const,
    resolved_language: "zh-CN" as const,
    mkt: "zh-CN" as const,
  };
  const mockWallpaperDataStats = {
    count: 3,
    earliest_end_date: "20240101",
    latest_end_date: "20240103",
  };

  beforeEach(() => {
    vi.clearAllMocks();

    // Mock invoke for ThemeContext initialization, MarketStatus and market groups
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === "get_settings") {
        return Promise.resolve(mockSettings);
      }
      if (cmd === "get_market_status") {
        return Promise.resolve({
          requested_mkt: "zh-CN",
          effective_mkt: "zh-CN",
          is_mismatch: false,
        });
      }
      if (cmd === "get_supported_mkts") {
        return Promise.resolve([
          {
            region: "asia_pacific",
            markets: [
              { code: "zh-CN", label: "中国大陆" },
              { code: "ja-JP", label: "日本" },
            ],
          },
          {
            region: "americas",
            markets: [{ code: "en-US", label: "United States" }],
          },
        ]);
      }
      if (cmd === "get_wallpaper_data_stats") {
        return Promise.resolve(mockWallpaperDataStats);
      }
      return Promise.resolve(undefined);
    });

    // 重置 mock 的实现
    mockUpdateSettings.mockResolvedValue(undefined);
    mockGetDefaultDirectory.mockResolvedValue(
      "/Users/Test/Pictures/BingWallpapers",
    );

    vi.spyOn(useSettingsModule, "useSettings").mockReturnValue({
      settings: mockSettings,
      loading: false,
      error: null,
      fetchSettings: vi.fn(),
      updateSettings: mockUpdateSettings,
      getDefaultDirectory: mockGetDefaultDirectory,
    });
  });

  it("should render settings modal", async () => {
    renderWithTheme(<Settings onClose={mockOnClose} />);

    // Should show either the settings content or loading state
    await waitFor(() => {
      // Check for settings title or loading state
      const title = screen.queryByRole("heading", { name: /设置/i });
      const loading = screen.queryByText(/加载设置中.../i);
      expect(title || loading).toBeInTheDocument();
    });
  });

  it("should close modal when close button is clicked", async () => {
    renderWithTheme(<Settings onClose={mockOnClose} />);

    const closeButton = await screen.findByText("×", {}, { timeout: 3000 });
    fireEvent.click(closeButton);

    expect(mockOnClose).toHaveBeenCalled();
  });

  it("should have form inputs when loaded", async () => {
    renderWithTheme(<Settings onClose={mockOnClose} />);

    const checkbox = await screen.findByLabelText(
      /自动应用新壁纸/i,
      {},
      { timeout: 3000 },
    );

    expect(checkbox).toBeInTheDocument();
  });

  it("should toggle auto-update checkbox", async () => {
    renderWithTheme(<Settings onClose={mockOnClose} />);

    const checkbox = (await screen.findByLabelText(
      /自动应用新壁纸/i,
      {},
      { timeout: 3000 },
    )) as HTMLInputElement;

    const initialValue = checkbox.checked;
    fireEvent.click(checkbox);

    await waitFor(() => {
      expect(mockUpdateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          auto_update: !initialValue,
        }),
      );
    });
  });

  it("should toggle new-wallpaper notification checkbox", async () => {
    renderWithTheme(<Settings onClose={mockOnClose} />);

    const checkbox = (await screen.findByLabelText(
      /发现新壁纸时通知/i,
      {},
      { timeout: 3000 },
    )) as HTMLInputElement;

    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);

    await waitFor(() => {
      expect(mockUpdateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          new_wallpaper_notification: true,
        }),
      );
    });
  });

  it("shows inline confirmation for 2.5 seconds and suppresses duplicate previews", async () => {
    renderWithTheme(<Settings onClose={mockOnClose} />);
    const button = await screen.findByRole("button", { name: "预览" });
    let finish!: () => void;
    vi.mocked(invoke).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    vi.useFakeTimers();
    try {
      fireEvent.click(button);
      expect(button).toBeDisabled();
      expect(button).toHaveTextContent("发送中");
      fireEvent.click(button);
      await act(async () => finish());
      expect(button).toHaveTextContent("已发送");
      expect(
        button.querySelector('svg[aria-hidden="true"]'),
      ).toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent("已发送");
      expect(button).toBeDisabled();
      act(() => vi.advanceTimersByTime(2499));
      expect(button).toHaveTextContent("已发送");
      act(() => vi.advanceTimersByTime(1));
      expect(button).toHaveTextContent("预览");
      expect(button).toBeEnabled();
      expect(
        vi
          .mocked(invoke)
          .mock.calls.filter(
            ([cmd]) => cmd === "send_test_wallpaper_notification",
          ),
      ).toHaveLength(1);
      expect(mockUpdateSettings).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers inline retry with the failure reason on hover and for assistive technology", async () => {
    renderWithTheme(<Settings onClose={mockOnClose} />);
    const button = await screen.findByRole("button", { name: "预览" });
    vi.mocked(invoke).mockRejectedValueOnce(new Error("没有可用壁纸"));
    fireEvent.click(button);
    const retry = await screen.findByRole("button", { name: "重试" });
    expect(retry).toBe(button);
    expect(retry).toHaveAttribute("title", "预览通知发送失败。 没有可用壁纸");
    expect(screen.getByRole("status")).toHaveTextContent("没有可用壁纸");
    expect(retry).toBeEnabled();

    fireEvent.click(retry);
    await screen.findByRole("button", { name: "已发送" });
    expect(button).not.toHaveAttribute("title");
    expect(screen.getByRole("status")).not.toHaveTextContent("没有可用壁纸");
  });

  it("should toggle launch at startup checkbox", async () => {
    renderWithTheme(<Settings onClose={mockOnClose} />);

    const checkbox = (await screen.findByLabelText(
      /开机自启动/i,
      {},
      { timeout: 3000 },
    )) as HTMLInputElement;

    const initialValue = checkbox.checked;
    fireEvent.click(checkbox);

    await waitFor(() => {
      expect(mockUpdateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          launch_at_startup: !initialValue,
        }),
      );
    });
  });

  it("should open folder picker when select folder button clicked", async () => {
    const mockOpen = vi.fn().mockResolvedValue("/test/path");
    vi.mocked(dialog.open).mockImplementation(mockOpen);

    renderWithTheme(<Settings onClose={mockOnClose} />);

    const selectButton = await screen.findByText(
      /更改/i,
      {},
      { timeout: 3000 },
    );
    fireEvent.click(selectButton);

    await waitFor(() => {
      expect(mockOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          directory: true,
          multiple: false,
        }),
      );
    });
  });

  it("should update save directory when folder selected", async () => {
    const mockOpen = vi.fn().mockResolvedValue("/new/folder");
    vi.mocked(dialog.open).mockImplementation(mockOpen);

    const onLibraryChange = vi.fn();
    renderWithTheme(
      <Settings onClose={mockOnClose} onLibraryChange={onLibraryChange} />,
    );

    const selectButton = await screen.findByText(
      /更改/i,
      {},
      { timeout: 3000 },
    );
    fireEvent.click(selectButton);

    await waitFor(() => {
      expect(mockUpdateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          save_directory: "/new/folder",
        }),
      );
      expect(onLibraryChange).toHaveBeenCalledOnce();
    });
  });

  it("should not update save directory when folder selection cancelled", async () => {
    const mockOpen = vi.fn().mockResolvedValue(null);
    vi.mocked(dialog.open).mockImplementation(mockOpen);

    renderWithTheme(<Settings onClose={mockOnClose} />);

    const selectButton = await screen.findByText(
      /更改/i,
      {},
      { timeout: 3000 },
    );

    fireEvent.click(selectButton);

    await waitFor(() => {
      expect(mockOpen).toHaveBeenCalled();
    });

    // updateSettings should not be called when dialog is cancelled
    expect(mockUpdateSettings).not.toHaveBeenCalled();
  });

  it("should open current save directory when open button clicked", async () => {
    renderWithTheme(<Settings onClose={mockOnClose} />);
    fireEvent.click(await screen.findByRole("button", { name: "打开" }));
    expect(invoke).toHaveBeenCalledWith("open_wallpaper_directory");
  });

  it("should handle folder selection error", async () => {
    const mockOpen = vi.fn().mockRejectedValue(new Error("Permission denied"));
    vi.mocked(dialog.open).mockImplementation(mockOpen);

    // Mock console.error
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    renderWithTheme(<Settings onClose={mockOnClose} />);

    const selectButton = await screen.findByText(
      /更改/i,
      {},
      { timeout: 3000 },
    );
    fireEvent.click(selectButton);

    await waitFor(
      () => {
        expect(consoleErrorSpy).toHaveBeenCalled();
      },
      { timeout: 3000 },
    );

    consoleErrorSpy.mockRestore();
  });

  it("should show restore default directory button when custom directory is set", async () => {
    // Mock settings with custom directory
    vi.spyOn(useSettingsModule, "useSettings").mockReturnValue({
      settings: { ...mockSettings, save_directory: "/custom/folder" },
      loading: false,
      error: null,
      fetchSettings: vi.fn(),
      updateSettings: mockUpdateSettings,
      getDefaultDirectory: mockGetDefaultDirectory,
    });

    renderWithTheme(<Settings onClose={mockOnClose} />);

    // Wait for component to render
    await screen.findByText(/更改/i, {}, { timeout: 3000 });

    // Restore default button should appear
    expect(screen.getByText(/恢复默认目录/i)).toBeInTheDocument();
  });

  it("should restore default directory when restore button clicked", async () => {
    // Mock settings with custom directory
    vi.spyOn(useSettingsModule, "useSettings").mockReturnValue({
      settings: { ...mockSettings, save_directory: "/custom/folder" },
      loading: false,
      error: null,
      fetchSettings: vi.fn(),
      updateSettings: mockUpdateSettings,
      getDefaultDirectory: mockGetDefaultDirectory,
    });

    const onLibraryChange = vi.fn();
    renderWithTheme(
      <Settings onClose={mockOnClose} onLibraryChange={onLibraryChange} />,
    );

    // Wait for component to render
    await screen.findByText(/更改/i, {}, { timeout: 3000 });

    // Click restore default
    const restoreButton = screen.getByText(/恢复默认目录/i);
    fireEvent.click(restoreButton);

    // Should call updateSettings with null to restore default
    await waitFor(() => {
      expect(mockUpdateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          save_directory: null,
        }),
      );
      expect(onLibraryChange).toHaveBeenCalledOnce();
    });
  });

  it("should toggle theme selection to light", async () => {
    renderWithTheme(<Settings onClose={mockOnClose} />);

    // Wait for component to render
    await screen.findByText(/更改/i, {}, { timeout: 3000 });

    // Find and click light theme radio
    const lightThemeRadio = screen.getByLabelText(/浅色/i) as HTMLInputElement;
    fireEvent.click(lightThemeRadio);

    await waitFor(() => {
      expect(mockUpdateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          theme: "light",
        }),
      );
    });
  });

  it("should toggle theme selection to dark", async () => {
    renderWithTheme(<Settings onClose={mockOnClose} />);

    // Wait for component to render
    await screen.findByText(/更改/i, {}, { timeout: 3000 });

    // Find and click dark theme radio
    const darkThemeRadio = screen.getByLabelText(/深色/i) as HTMLInputElement;
    fireEvent.click(darkThemeRadio);

    await waitFor(() => {
      expect(mockUpdateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          theme: "dark",
        }),
      );
    });
  });

  it("should toggle language selection", async () => {
    const mockSetLanguage = vi.fn();
    const mockOnLibraryChange = vi.fn();

    // Mock useI18n hook
    vi.doMock("../i18n/I18nContext", () => ({
      useI18n: () => ({
        t: (key: string) => key,
        setLanguage: mockSetLanguage,
      }),
    }));

    renderWithTheme(
      <Settings onClose={mockOnClose} onLibraryChange={mockOnLibraryChange} />,
    );

    // Wait for component to render
    await screen.findByText(/更改/i, {}, { timeout: 3000 });

    // Find and click English language radio
    const enRadio = screen.getByLabelText(/English/i) as HTMLInputElement;
    fireEvent.click(enRadio);

    await waitFor(() => {
      expect(mockUpdateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          language: "en-US",
        }),
      );
    });
    expect(mockOnLibraryChange).not.toHaveBeenCalled();
  });

  it("should handle settings update error", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});

    mockUpdateSettings.mockRejectedValueOnce(new Error("Update failed"));

    renderWithTheme(<Settings onClose={mockOnClose} />);

    const checkbox = (await screen.findByLabelText(
      /自动应用新壁纸/i,
      {},
      { timeout: 3000 },
    )) as HTMLInputElement;

    fireEvent.click(checkbox);

    // Wait for the update to be attempted
    await waitFor(
      () => {
        expect(mockUpdateSettings).toHaveBeenCalled();
      },
      { timeout: 1000 },
    );

    // Wait for error handling
    await waitFor(
      () => {
        expect(consoleErrorSpy).toHaveBeenCalled();
      },
      { timeout: 1000 },
    );

    consoleErrorSpy.mockRestore();
    alertSpy.mockRestore();
  });

  it("should handle getDefaultDirectory error", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    mockGetDefaultDirectory.mockRejectedValueOnce(
      new Error("Failed to get default directory"),
    );

    renderWithTheme(<Settings onClose={mockOnClose} />);

    // Component should still render even if getDefaultDirectory fails
    await screen.findByText(/更改/i, {}, { timeout: 3000 });

    // Check for settings title or loading state
    const title = screen.queryByRole("heading", { name: /设置/i });
    const loading = screen.queryByText(/加载设置中.../i);
    expect(title || loading).toBeInTheDocument();

    consoleErrorSpy.mockRestore();
  });

  it("should show loading state when settings are loading", () => {
    vi.spyOn(useSettingsModule, "useSettings").mockReturnValue({
      settings: null,
      loading: true,
      error: null,
      fetchSettings: vi.fn(),
      updateSettings: mockUpdateSettings,
      getDefaultDirectory: mockGetDefaultDirectory,
    });

    renderWithTheme(<Settings onClose={mockOnClose} />);

    expect(screen.getByText(/加载设置中.../i)).toBeInTheDocument();
  });

  // ─── mkt-mismatch 告警（pull 模式） ───

  it("should show mkt mismatch warning when get_market_status returns mismatch", async () => {
    // 覆盖 invoke mock，让 get_market_status 返回 mismatch 状态
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === "get_settings") {
        return Promise.resolve(mockSettings);
      }
      if (cmd === "get_market_status") {
        return Promise.resolve({
          requested_mkt: "en-US",
          effective_mkt: "zh-CN",
          is_mismatch: true,
        });
      }
      if (cmd === "get_supported_mkts") {
        return Promise.resolve([
          {
            region: "asia_pacific",
            markets: [{ code: "zh-CN", label: "中国大陆" }],
          },
        ]);
      }
      if (cmd === "get_wallpaper_data_stats") {
        return Promise.resolve(mockWallpaperDataStats);
      }
      return Promise.resolve(undefined);
    });

    renderWithTheme(<Settings onClose={mockOnClose} />);

    await waitFor(() => {
      // 告警文案包含"实际返回了 zh-CN"
      expect(screen.getByText(/实际返回了 zh-CN/)).toBeInTheDocument();
    });

    // 应有 dismiss 按钮
    expect(screen.getByLabelText("关闭市场提示")).toBeInTheDocument();
  });

  it("should not show mkt mismatch warning when no mismatch", async () => {
    // 默认 mock 已返回 is_mismatch: false
    renderWithTheme(<Settings onClose={mockOnClose} />);

    await screen.findByText(/更改/i, {}, { timeout: 3000 });

    // 不应有 dismiss 按钮（即没有告警）
    expect(screen.queryByLabelText("关闭市场提示")).not.toBeInTheDocument();
  });

  it("should dismiss mkt mismatch warning when dismiss button is clicked", async () => {
    // 覆盖 invoke mock，让 get_market_status 返回 mismatch 状态
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === "get_settings") {
        return Promise.resolve(mockSettings);
      }
      if (cmd === "get_market_status") {
        return Promise.resolve({
          requested_mkt: "en-US",
          effective_mkt: "zh-CN",
          is_mismatch: true,
        });
      }
      if (cmd === "get_supported_mkts") {
        return Promise.resolve([
          {
            region: "asia_pacific",
            markets: [{ code: "zh-CN", label: "中国大陆" }],
          },
        ]);
      }
      if (cmd === "get_wallpaper_data_stats") {
        return Promise.resolve(mockWallpaperDataStats);
      }
      return Promise.resolve(undefined);
    });

    renderWithTheme(<Settings onClose={mockOnClose} />);

    const dismissButton = await screen.findByLabelText("关闭市场提示");
    fireEvent.click(dismissButton);
    expect(screen.getByRole("combobox", { name: "壁纸市场" })).toHaveFocus();
    expect(
      screen.getByText("壁纸来源与界面语言可分别设置。"),
    ).toBeInTheDocument();

    // 点击 dismiss 后告警消失
    await waitFor(() => {
      expect(screen.queryByLabelText("关闭市场提示")).not.toBeInTheDocument();
    });
  });

  // ─── mkt 切换时序 ───

  it("should await settings save before triggering refresh on mkt change", async () => {
    const callOrder: string[] = [];

    // 模拟 updateSettings 有延迟
    mockUpdateSettings.mockImplementation(async () => {
      callOrder.push("updateSettings");
    });

    const mockOnLibraryChange = vi.fn(() => {
      callOrder.push("onLibraryChange");
    });

    renderWithTheme(
      <Settings onClose={mockOnClose} onLibraryChange={mockOnLibraryChange} />,
    );

    await screen.findByText(/更改/i, {}, { timeout: 3000 });

    // 找到 mkt 下拉选择器并切换
    const mktSelect = screen.getByDisplayValue(/中国大陆/i);
    fireEvent.change(mktSelect, { target: { value: "ja-JP" } });

    // 等待两个回调都执行完成
    await waitFor(() => {
      expect(mockOnLibraryChange).toHaveBeenCalled();
    });

    // 验证顺序：updateSettings 必须在 onLibraryChange 之前
    expect(callOrder).toEqual(["updateSettings", "onLibraryChange"]);
  });

  it("should update mkt setting when market dropdown is changed", async () => {
    renderWithTheme(<Settings onClose={mockOnClose} />);

    await screen.findByText(/更改/i, {}, { timeout: 3000 });

    const mktSelect = screen.getByDisplayValue(/中国大陆/i);
    fireEvent.change(mktSelect, { target: { value: "en-US" } });

    await waitFor(() => {
      expect(mockUpdateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          mkt: "en-US",
        }),
      );
    });
  });

  // ─── Helper: mock invoke with extra command handler ───

  function mockInvokeWith(handler: (cmd: string) => unknown | undefined) {
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === "get_settings") return Promise.resolve(mockSettings);
      if (cmd === "get_market_status") {
        return Promise.resolve({
          requested_mkt: "zh-CN",
          effective_mkt: "zh-CN",
          is_mismatch: false,
        });
      }
      if (cmd === "get_supported_mkts") {
        return Promise.resolve([
          {
            region: "asia_pacific",
            markets: [{ code: "zh-CN", label: "中国大陆" }],
          },
        ]);
      }
      if (cmd === "get_wallpaper_data_stats") {
        return Promise.resolve(mockWallpaperDataStats);
      }
      const result = handler(cmd);
      if (result !== undefined) return result as Promise<unknown>;
      return Promise.resolve(undefined);
    });
  }

  describe("library repair", () => {
    const unchanged: RepairResult = {
      images_recovered: 0,
      duplicates_removed: 0,
      unresolved: 0,
      images_failed: 0,
    };

    it("repairs the current library without a picker and refreshes the statistics", async () => {
      let finish!: (value: RepairResult) => void;
      mockInvokeWith((cmd) => {
        if (cmd === "repair_wallpapers")
          return new Promise<RepairResult>((resolve) => {
            finish = resolve;
          });
      });
      renderWithTheme(<Settings onClose={mockOnClose} />);
      const repair = await screen.findByRole("button", { name: "修复" });
      expect(repair).toHaveAccessibleDescription(/当前图库.*联网.*原图会保留/);
      vi.mocked(invoke).mockClear();
      fireEvent.click(repair);
      await waitFor(() =>
        expect(invoke).toHaveBeenCalledWith("repair_wallpapers"),
      );
      expect(repair).toHaveTextContent("修复中…");
      expect(repair).toHaveAttribute("aria-busy", "true");
      for (const name of ["导入", "导出", "更改", "修复中…"]) {
        const button = screen.getByRole("button", { name });
        expect(button).toBeDisabled();
        fireEvent.click(button);
      }
      expect(screen.getByLabelText("壁纸市场")).toBeDisabled();
      expect(dialog.open).not.toHaveBeenCalled();
      expect(
        vi
          .mocked(invoke)
          .mock.calls.filter(([cmd]) => cmd === "repair_wallpapers"),
      ).toHaveLength(1);
      const event = "wallpaper-repair-progress";
      const progress = vi
        .mocked(listen)
        .mock.calls.find(([name]) => name === event)![1];
      act(() =>
        progress({ id: 1, event, payload: { completed: 0, total: 0 } }),
      );
      expect(screen.queryByRole("progressbar")).toBeNull();
      act(() =>
        progress({ id: 1, event, payload: { completed: 3, total: 16 } }),
      );
      expect(screen.getByRole("progressbar")).toHaveAttribute(
        "aria-valuetext",
        "修复中 3/16",
      );
      expect(screen.getByText("3/16")).toBeVisible();
      await act(async () =>
        finish({ ...unchanged, images_recovered: 16, duplicates_removed: 1 }),
      );
      expect(screen.queryByRole("progressbar")).toBeNull();
      expect(
        screen.getByText("已恢复 16 张 · 已移除 1 张重复图片"),
      ).toHaveAttribute("role", "status");
      expect(invoke).toHaveBeenCalledWith("get_wallpaper_data_stats");
      expect(mockUpdateSettings).not.toHaveBeenCalled();
      expect(repair).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "显示壁纸统计" }));
      expect(screen.getByText(/3 张壁纸 ·/)).toBeInTheDocument();
    });

    it("reports incomplete repairs and allows a second check", async () => {
      const repair = vi
        .fn()
        .mockResolvedValueOnce({
          images_recovered: 2,
          duplicates_removed: 3,
          unresolved: 4,
          images_failed: 1,
        })
        .mockResolvedValueOnce(unchanged);
      mockInvokeWith((cmd) =>
        cmd === "repair_wallpapers" ? repair() : undefined,
      );
      renderWithTheme(<Settings onClose={mockOnClose} />);
      const button = await screen.findByRole("button", { name: "修复" });
      fireEvent.click(button);
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "已恢复 2 张 · 已移除 3 张重复图片 · 保留 4 个未处理文件 · 1 张恢复失败，可重试",
      );
      fireEvent.click(button);
      expect(await screen.findByText("无需修复")).toHaveAttribute(
        "role",
        "status",
      );
      expect(screen.queryByRole("alert")).toBeNull();
      expect(repair).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["CORRUPT_INDEX", "图库索引已损坏，无法修复"],
      ["UNSUPPORTED_INDEX", "暂不支持此图库索引版本"],
      ["REPAIR_IN_PROGRESS", "图库正在修复，请稍后重试"],
      ["DIRECTORY_CHANGED", "图库目录已更改，请重试"],
      [new Error("I/O failed"), "修复失败，请重试"],
    ])("shows a concise error for %s", async (error, message) => {
      mockInvokeWith((cmd) => {
        if (cmd === "repair_wallpapers") return Promise.reject(error);
      });
      renderWithTheme(<Settings onClose={mockOnClose} />);
      const button = await screen.findByRole("button", { name: "修复" });
      fireEvent.click(button);
      expect(await screen.findByRole("alert")).toHaveTextContent(message);
      expect(button).toBeEnabled();
      expect(screen.getByRole("button", { name: "更改" })).toBeEnabled();
      expect(screen.queryByRole("progressbar")).toBeNull();
    });

    it("waits for a directory change before allowing repair", async () => {
      let saved!: () => void;
      mockUpdateSettings.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            saved = resolve;
          }),
      );
      vi.mocked(dialog.open).mockResolvedValueOnce("/new/path");
      renderWithTheme(<Settings onClose={mockOnClose} />);
      const repair = await screen.findByRole("button", { name: "修复" });
      fireEvent.click(screen.getByRole("button", { name: "更改" }));
      await waitFor(() => expect(mockUpdateSettings).toHaveBeenCalledOnce());
      expect(repair).toBeDisabled();
      fireEvent.click(repair);
      expect(invoke).not.toHaveBeenCalledWith("repair_wallpapers");
      await act(async () => saved());
      expect(repair).toBeEnabled();
    });
  });

  // ─── 数据导入 ───

  it("should render import action in data section", async () => {
    renderWithTheme(<Settings onClose={mockOnClose} />);

    await screen.findByText(/^数据管理$/i, {}, { timeout: 3000 });
    expect(
      screen.getByText(/^3 张壁纸 · 2024\.01\.01 - 2024\.01\.03$/i),
    ).toBeInTheDocument();

    const importButton = screen.getByText(/^导入$/i);
    expect(importButton).toBeInTheDocument();
    expect(importButton).not.toBeDisabled();
    expect(screen.queryByText(/^数据导入$/i)).not.toBeInTheDocument();
  });

  it("should open directory picker when import button clicked", async () => {
    const mockOpen = vi.fn().mockResolvedValue(null);
    vi.mocked(dialog.open).mockImplementation(mockOpen);

    renderWithTheme(<Settings onClose={mockOnClose} />);

    const importButton = await screen.findByText(
      /^导入$/i,
      {},
      { timeout: 3000 },
    );
    fireEvent.click(importButton);

    await waitFor(() => {
      expect(mockOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          directory: true,
          multiple: false,
        }),
      );
    });
  });

  it("keeps the transfer result in the statistics row and blocks overlapping transfers", async () => {
    let finish!: (dir: string | null) => void;
    vi.mocked(dialog.open).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    renderWithTheme(<Settings onClose={mockOnClose} />);
    const exportButton = await screen.findByRole("button", { name: "导出" });
    const importButton = screen.getByRole("button", { name: "导入" });
    fireEvent.click(importButton);
    expect(importButton).toHaveAttribute("aria-busy", "true");
    expect(exportButton).toBeDisabled();
    expect(screen.getByRole("button", { name: "修复" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "更改" })).toBeDisabled();
    fireEvent.click(exportButton);
    expect(dialog.open).toHaveBeenCalledOnce();
    await act(async () => finish(null));
    expect(importButton).toBeEnabled();
    expect(exportButton).toBeEnabled();
    expect(screen.getByText(/3 张壁纸 ·/)).toBeInTheDocument();
  });

  it("should show success message after successful import", async () => {
    vi.mocked(dialog.open).mockResolvedValue("/import/source");
    mockInvokeWith((cmd) => {
      if (cmd === "import_wallpapers") {
        return Promise.resolve({
          metadata_new: 35,
          metadata_updated: 7,
          metadata_skipped: 0,
          images_copied: 10,
          images_skipped: 5,
          images_failed: 0,
          mkt_count: 2,
        });
      }
    });

    renderWithTheme(<Settings onClose={mockOnClose} />);

    const importButton = await screen.findByText(
      /^导入$/i,
      {},
      { timeout: 3000 },
    );
    fireEvent.click(importButton);

    await waitFor(() => {
      expect(screen.getByText(/新增 35 条/)).toBeInTheDocument();
      expect(screen.getByText(/更新 7 条/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/3 张壁纸 ·/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "显示壁纸统计" }));
    expect(screen.queryByText(/新增 35 条/)).toBeNull();
    expect(screen.getByText(/3 张壁纸 ·/)).toBeInTheDocument();
  });

  it("should show up-to-date message when nothing changed", async () => {
    vi.mocked(dialog.open).mockResolvedValue("/import/source");
    mockInvokeWith((cmd) => {
      if (cmd === "import_wallpapers") {
        return Promise.resolve({
          metadata_new: 0,
          metadata_updated: 0,
          metadata_skipped: 0,
          images_copied: 0,
          images_skipped: 5,
          images_failed: 0,
          mkt_count: 1,
        });
      }
    });

    renderWithTheme(<Settings onClose={mockOnClose} />);

    const importButton = await screen.findByText(
      /^导入$/i,
      {},
      { timeout: 3000 },
    );
    fireEvent.click(importButton);

    await waitFor(() => {
      expect(screen.getByText(/所有数据已是最新/)).toBeInTheDocument();
    });
  });

  it("should not show up-to-date message when import has skipped metadata", async () => {
    vi.mocked(dialog.open).mockResolvedValue("/import/source");
    mockInvokeWith((cmd) => {
      if (cmd === "import_wallpapers") {
        return Promise.resolve({
          metadata_new: 0,
          metadata_updated: 0,
          metadata_skipped: 3,
          images_copied: 0,
          images_skipped: 0,
          images_failed: 0,
          mkt_count: 1,
        });
      }
    });

    renderWithTheme(<Settings onClose={mockOnClose} />);

    const importButton = await screen.findByText(
      /^导入$/i,
      {},
      { timeout: 3000 },
    );
    fireEvent.click(importButton);

    await waitFor(() => {
      expect(screen.getByText(/新增 0 条/)).toBeInTheDocument();
      expect(screen.queryByText(/所有数据已是最新/)).not.toBeInTheDocument();
    });
  });

  it("should show error message on import failure", async () => {
    vi.mocked(dialog.open).mockResolvedValue("/bad/source");
    mockInvokeWith((cmd) => {
      if (cmd === "import_wallpapers") {
        return Promise.reject("SAME_DIRECTORY");
      }
    });

    renderWithTheme(<Settings onClose={mockOnClose} />);

    const importButton = await screen.findByText(
      /^导入$/i,
      {},
      { timeout: 3000 },
    );
    fireEvent.click(importButton);

    await waitFor(() => {
      expect(screen.getByText(/不能从当前壁纸目录导入/)).toBeInTheDocument();
    });
  });

  it("should not import when directory selection is cancelled", async () => {
    const mockOpen = vi.fn().mockResolvedValue(null);
    vi.mocked(dialog.open).mockImplementation(mockOpen);

    renderWithTheme(<Settings onClose={mockOnClose} />);

    const importButton = await screen.findByText(
      /^导入$/i,
      {},
      { timeout: 3000 },
    );
    fireEvent.click(importButton);

    await waitFor(() => {
      expect(mockOpen).toHaveBeenCalled();
    });

    expect(invoke).not.toHaveBeenCalledWith(
      "import_wallpapers",
      expect.anything(),
    );
  });

  // ─── 数据导出 ───

  it("should render export action in data section", async () => {
    renderWithTheme(<Settings onClose={mockOnClose} />);

    await screen.findByText(/^数据管理$/i, {}, { timeout: 3000 });
    expect(
      screen.getByText(/^3 张壁纸 · 2024\.01\.01 - 2024\.01\.03$/i),
    ).toBeInTheDocument();

    const exportButton = screen.getByText(/^导出$/i);
    expect(exportButton).toBeInTheDocument();
    expect(exportButton).not.toBeDisabled();
    expect(screen.queryByText(/^数据导出$/i)).not.toBeInTheDocument();
  });

  it("should open directory picker when export button clicked", async () => {
    const mockOpen = vi.fn().mockResolvedValue(null);
    vi.mocked(dialog.open).mockImplementation(mockOpen);

    renderWithTheme(<Settings onClose={mockOnClose} />);

    const exportButton = await screen.findByText(
      /^导出$/i,
      {},
      { timeout: 3000 },
    );
    fireEvent.click(exportButton);

    await waitFor(() => {
      expect(mockOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          directory: true,
          multiple: false,
        }),
      );
    });
  });

  it("should show success message after successful export", async () => {
    vi.mocked(dialog.open).mockResolvedValue("/export/target");
    mockInvokeWith((cmd) => {
      if (cmd === "export_wallpapers") {
        return Promise.resolve({
          metadata_new: 25,
          metadata_updated: 5,
          metadata_skipped: 0,
          images_copied: 8,
          images_skipped: 3,
          images_failed: 0,
          mkt_count: 1,
        });
      }
    });

    renderWithTheme(<Settings onClose={mockOnClose} />);

    const exportButton = await screen.findByText(
      /^导出$/i,
      {},
      { timeout: 3000 },
    );
    fireEvent.click(exportButton);

    await waitFor(() => {
      expect(screen.getByText(/新增 25 条/)).toBeInTheDocument();
    });
  });

  it("should not show up-to-date message when export has failed images", async () => {
    vi.mocked(dialog.open).mockResolvedValue("/export/target");
    mockInvokeWith((cmd) => {
      if (cmd === "export_wallpapers") {
        return Promise.resolve({
          metadata_new: 0,
          metadata_updated: 0,
          metadata_skipped: 0,
          images_copied: 0,
          images_skipped: 0,
          images_failed: 2,
          mkt_count: 1,
        });
      }
    });

    renderWithTheme(<Settings onClose={mockOnClose} />);

    const exportButton = await screen.findByText(
      /^导出$/i,
      {},
      { timeout: 3000 },
    );
    fireEvent.click(exportButton);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("2 张图片复制失败");
      expect(
        screen.queryByText(/目标目录数据已是最新/),
      ).not.toBeInTheDocument();
    });
  });

  it("should show error message on export to same directory", async () => {
    vi.mocked(dialog.open).mockResolvedValue("/same/dir");
    mockInvokeWith((cmd) => {
      if (cmd === "export_wallpapers") {
        return Promise.reject("SAME_DIRECTORY");
      }
    });

    renderWithTheme(<Settings onClose={mockOnClose} />);

    const exportButton = await screen.findByText(
      /^导出$/i,
      {},
      { timeout: 3000 },
    );
    fireEvent.click(exportButton);

    await waitFor(() => {
      expect(screen.getByText(/不能导出到当前壁纸目录/)).toBeInTheDocument();
    });
  });

  it("should not export when directory selection is cancelled", async () => {
    const mockOpen = vi.fn().mockResolvedValue(null);
    vi.mocked(dialog.open).mockImplementation(mockOpen);

    renderWithTheme(<Settings onClose={mockOnClose} />);

    const exportButton = await screen.findByText(
      /^导出$/i,
      {},
      { timeout: 3000 },
    );
    fireEvent.click(exportButton);

    await waitFor(() => {
      expect(mockOpen).toHaveBeenCalled();
    });

    expect(invoke).not.toHaveBeenCalledWith(
      "export_wallpapers",
      expect.anything(),
    );
  });
});
