import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, screen, fireEvent, waitFor } from "@testing-library/react";
import { renderWithI18n } from "../test/test-utils";
import { WallpaperCard } from "./WallpaperCard";
import type { LocalWallpaper } from "../types";
import { invoke } from "@tauri-apps/api/core";
import * as eventModule from "@tauri-apps/api/event";
import type { UnlistenFn } from "@tauri-apps/api/event";

vi.mock("@tauri-apps/plugin-opener");
vi.mock("@tauri-apps/api/core", () => {
  const globalWindow = globalThis.window as {
    __TAURI_INTERNALS__?: {
      invoke: (cmd: string, args?: unknown) => Promise<unknown>;
    };
  };
  return {
    invoke: vi.fn((cmd: string, args?: unknown) => {
      if (globalWindow && globalWindow.__TAURI_INTERNALS__) {
        return globalWindow.__TAURI_INTERNALS__.invoke(cmd, args);
      }
      return Promise.resolve(undefined);
    }),
    convertFileSrc: vi.fn((path: string) => `asset://localhost/${path}`),
  };
});

describe("WallpaperCard", () => {
  const mockWallpaper: LocalWallpaper = {
    end_date: "20240102",
    title: "测试壁纸",
    copyright: "测试地点 (测试作者)",
    copyright_link: "https://example.com/details",
    urlbase: "/th?id=OHR.Test",
  };

  const mockOnSetWallpaper = vi.fn();
  const mockWallpaperDirectory = "/path/to/wallpapers";
  let mockUnlisten: UnlistenFn;

  beforeEach(() => {
    vi.clearAllMocks();
    mockUnlisten = vi.fn();
    vi.mocked(eventModule.listen).mockReturnValue(
      Promise.resolve(mockUnlisten),
    );
  });

  it("should render wallpaper card with title and subtitle", () => {
    renderWithI18n(
      <WallpaperCard
        wallpaper={mockWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    expect(screen.getByText("测试壁纸")).toBeInTheDocument();
    expect(screen.getByText("测试地点")).toBeInTheDocument();
  });

  it("should render wallpaper image", () => {
    renderWithI18n(
      <WallpaperCard
        wallpaper={mockWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    const image = screen.getByAltText("测试壁纸") as HTMLImageElement;
    expect(image).toBeInTheDocument();
    expect(image.src).toContain("asset://localhost/");
  });

  it("should call onSetWallpaper when button is clicked", () => {
    renderWithI18n(
      <WallpaperCard
        wallpaper={mockWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    // 模拟图片加载完成
    const image = screen.getByAltText("测试壁纸") as HTMLImageElement;
    fireEvent.load(image);

    const button = screen.getByRole("button", { name: /设置壁纸/i });
    fireEvent.click(button);

    expect(mockOnSetWallpaper).toHaveBeenCalledTimes(1);
  });

  it("should parse copyright correctly", () => {
    const description =
      "雕塑《知识之躯》，由豪梅·普兰萨创作，位于德国法兰克福的法兰克福歌德大学";
    const wallpaperWithCopyright = {
      ...mockWallpaper,
      title: "知识之躯",
      copyright: `${description} (摄影师名字)`,
    };

    renderWithI18n(
      <WallpaperCard
        wallpaper={wallpaperWithCopyright}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    expect(screen.getByText("知识之躯")).toBeInTheDocument();
    expect(screen.getByText(description)).toHaveAttribute("title", description);
  });

  it("opens Bing only from the explicit source action", async () => {
    const { openUrl } = await import("@tauri-apps/plugin-opener");

    renderWithI18n(
      <WallpaperCard
        wallpaper={mockWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    const imageContainer = screen.getByTitle("在 Bing 查看");
    fireEvent.click(imageContainer);

    expect(openUrl).toHaveBeenCalledWith(mockWallpaper.copyright_link);
  });

  it("should handle click when copyright_link is empty", () => {
    const wallpaperWithoutLink = { ...mockWallpaper, copyright_link: "" };

    renderWithI18n(
      <WallpaperCard
        wallpaper={wallpaperWithoutLink}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    expect(screen.queryByTitle("在 Bing 查看")).not.toBeInTheDocument();
    fireEvent.load(screen.getByAltText("测试壁纸"));
    fireEvent.click(screen.getByRole("button", { name: /预览壁纸/ }));
    expect(screen.getByRole("dialog")).toHaveTextContent("测试地点 (测试作者)");
  });

  it("should show loading state initially", () => {
    renderWithI18n(
      <WallpaperCard
        wallpaper={mockWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );
    expect(screen.getByRole("status")).toHaveAccessibleName("加载中...");
  });

  it("should show error state when image fails to load", async () => {
    renderWithI18n(
      <WallpaperCard
        wallpaper={mockWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    const image = screen.getByAltText("测试壁纸") as HTMLImageElement;
    // 先触发 load 事件，确保 waitingForDownload 为 false
    fireEvent.load(image);
    // 然后触发 error 事件
    fireEvent.error(image);

    await waitFor(() => {
      // 实际文本是 "加载失败"（不是 "图片加载失败"）
      expect(screen.getByText(/加载失败/i)).toBeInTheDocument();
    });
  });

  it("should show retry button when image fails to load", async () => {
    renderWithI18n(
      <WallpaperCard
        wallpaper={mockWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    const image = screen.getByAltText("测试壁纸") as HTMLImageElement;
    // 先触发 load 事件，确保 waitingForDownload 为 false
    fireEvent.load(image);
    // 然后触发 error 事件
    fireEvent.error(image);

    await waitFor(() => {
      // 实际按钮文本是 "重新加载"（不是 "重试"）
      const retryButton = screen.getByRole("button", { name: /重新加载/i });
      expect(retryButton).toBeInTheDocument();
    });
  });

  it("should call handleManualRetry when retry button is clicked", async () => {
    const { container } = renderWithI18n(
      <WallpaperCard
        wallpaper={mockWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    const image = screen.getByAltText("测试壁纸") as HTMLImageElement;
    // Simulate image load first, then error
    fireEvent.load(image);
    fireEvent.error(image);

    await waitFor(() => {
      // 实际文本是 "加载失败"（不是 "图片加载失败"）
      expect(screen.getByText(/加载失败/i)).toBeInTheDocument();
    });

    // 实际按钮文本是 "重新加载"（不是 "重试"）
    const retryButton = screen.getByRole("button", { name: /重新加载/i });
    fireEvent.click(retryButton);

    expect(await screen.findByRole("status")).toBeInTheDocument();
    await waitFor(() =>
      expect(container.querySelector("img")?.src).toContain("?retry=1"),
    );
  });

  it("shows a bounded failure when a download event is missed and recovers on success", async () => {
    let completed!: (event: { payload: string }) => void;
    vi.mocked(eventModule.listen).mockImplementation(async (name, cb) => {
      if (name === "image-downloaded") completed = cb as typeof completed;
      return mockUnlisten;
    });
    vi.useFakeTimers();
    try {
      renderWithI18n(
        <WallpaperCard
          wallpaper={mockWallpaper}
          onSetWallpaper={mockOnSetWallpaper}
          wallpaperDirectory={mockWallpaperDirectory}
        />,
      );
      fireEvent.error(screen.getByAltText("测试壁纸"));
      act(() => vi.advanceTimersByTime(10000));
      expect(screen.getByText("加载失败")).toBeInTheDocument();
      act(() => completed({ payload: "20240102_ja-JP_0123456789abcdef.jpg" }));
      expect(screen.getByText("加载失败")).toBeInTheDocument();
      act(() => completed({ payload: "20240102.jpg" }));
      expect(screen.getByAltText("测试壁纸").getAttribute("src")).toContain(
        "retry=1",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("only shows errors for the matching market file and retries without applying", async () => {
    const file_name = "20240102_zh-CN_0123456789abcdef.jpg";
    let failed!: (event: { payload: string }) => void;
    vi.mocked(eventModule.listen).mockImplementation(async (name, cb) => {
      if (name === "image-download-failed") failed = cb as typeof failed;
      return mockUnlisten;
    });
    renderWithI18n(
      <WallpaperCard
        wallpaper={{ ...mockWallpaper, file_name }}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );
    act(() => failed({ payload: file_name.replace("zh-CN", "en-US") }));
    expect(screen.queryByText("加载失败")).toBeNull();
    act(() => failed({ payload: file_name }));
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    await screen.findByAltText("测试壁纸");
    expect(invoke).toHaveBeenCalledWith("retry_wallpaper_download", {
      filePath: mockWallpaperDirectory + "/" + file_name,
    });
    expect(mockOnSetWallpaper).not.toHaveBeenCalled();
  });

  it("keeps retry available when the initial image error follows a download failure", async () => {
    let failed!: (event: { payload: string }) => void;
    vi.mocked(eventModule.listen).mockImplementation(async (name, cb) => {
      if (name === "image-download-failed") failed = cb as typeof failed;
      return mockUnlisten;
    });
    renderWithI18n(
      <WallpaperCard
        wallpaper={mockWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );
    const image = await screen.findByAltText("测试壁纸");
    act(() => {
      failed({ payload: "20240102.jpg" });
      fireEvent.error(image);
    });
    expect(screen.getByRole("button", { name: "重新加载" })).toBeEnabled();
  });

  it("keeps the image loaded by the download event when the retry command resolves later", async () => {
    let completed!: (event: { payload: string }) => void;
    vi.mocked(eventModule.listen).mockImplementation(async (name, cb) => {
      if (name === "image-downloaded") completed = cb as typeof completed;
      return mockUnlisten;
    });
    renderWithI18n(
      <WallpaperCard
        wallpaper={mockWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );
    const image = await screen.findByAltText("测试壁纸");
    fireEvent.load(image);
    fireEvent.error(image);
    let finish!: () => void;
    const result = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.mocked(invoke).mockReturnValueOnce(result);
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    act(() => completed({ payload: "20240102.jpg" }));
    const downloaded = screen.getByAltText("测试壁纸");
    fireEvent.load(downloaded);
    await act(async () => {
      finish();
      await result;
    });
    expect(screen.getByAltText("测试壁纸")).toBe(downloaded);
    expect(screen.getByRole("button", { name: "设置壁纸" })).toBeEnabled();
  });

  it.each([
    ["20240102_zh-CN_0123456789abcdefr.jpg", undefined, true],
    ["20240102r.jpg", "20240102r.jpg", true],
    ["20240102.jpg", undefined, false],
    ["20240102_en-US_0123456789abcdef.jpg", undefined, false],
  ])(
    "identifies the current image %s without assuming date equality",
    (current, legacy, expected) => {
      renderWithI18n(
        <WallpaperCard
          wallpaper={{
            ...mockWallpaper,
            file_name: "20240102_zh-CN_0123456789abcdef.jpg",
            legacy_file_name: legacy,
          }}
          onSetWallpaper={mockOnSetWallpaper}
          wallpaperDirectory={mockWallpaperDirectory}
          currentPath={mockWallpaperDirectory + "/" + current}
        />,
      );
      fireEvent.load(screen.getByAltText("测试壁纸"));
      expect(!!screen.queryByText("当前壁纸")).toBe(expected);
    },
  );

  it("should disable button when loading", () => {
    renderWithI18n(
      <WallpaperCard
        wallpaper={mockWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    expect(screen.getByRole("button", { name: /加载中/ })).toBeDisabled();
  });

  it("should enable button when image is loaded", async () => {
    renderWithI18n(
      <WallpaperCard
        wallpaper={mockWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    const image = screen.getByAltText("测试壁纸") as HTMLImageElement;
    fireEvent.load(image);

    await waitFor(() => {
      const button = screen.getByRole("button", { name: /设置壁纸/i });
      expect(button).not.toBeDisabled();
    });
  });

  it("should handle copyright without parentheses", () => {
    const wallpaperSimple = {
      ...mockWallpaper,
      copyright: "简单版权信息",
    };

    renderWithI18n(
      <WallpaperCard
        wallpaper={wallpaperSimple}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    expect(screen.getByText("简单版权信息")).toBeInTheDocument();
  });

  it("should handle openUrl error gracefully", async () => {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    vi.mocked(openUrl).mockRejectedValueOnce(new Error("Failed to open"));

    renderWithI18n(
      <WallpaperCard
        wallpaper={mockWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    const imageContainer = screen.getByTitle("在 Bing 查看");
    fireEvent.click(imageContainer);

    await waitFor(() => {
      expect(consoleErrorSpy).toHaveBeenCalled();
    });

    consoleErrorSpy.mockRestore();
  });

  it("should update when wallpaper title changes", () => {
    const { rerender } = renderWithI18n(
      <WallpaperCard
        wallpaper={mockWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    expect(screen.getByText("测试壁纸")).toBeInTheDocument();

    const updatedWallpaper = { ...mockWallpaper, title: "新标题" };
    rerender(
      <WallpaperCard
        wallpaper={updatedWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    expect(screen.getByText("新标题")).toBeInTheDocument();
  });

  it("should update when wallpaper copyright changes", () => {
    const { rerender } = renderWithI18n(
      <WallpaperCard
        wallpaper={mockWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    expect(screen.getByText("测试地点")).toBeInTheDocument();

    const updatedWallpaper = { ...mockWallpaper, copyright: "新地点 (新作者)" };
    rerender(
      <WallpaperCard
        wallpaper={updatedWallpaper}
        onSetWallpaper={mockOnSetWallpaper}
        wallpaperDirectory={mockWallpaperDirectory}
      />,
    );

    expect(screen.getByText("新地点")).toBeInTheDocument();
  });
});
