import { StrictMode } from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, screen, fireEvent, waitFor } from "@testing-library/react";
import { UpdateDialog } from "./UpdateDialog";
import { renderWithI18n } from "../test/test-utils";
import { openUrl } from "@tauri-apps/plugin-opener";
import { invoke } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { Update, DownloadEvent } from "@tauri-apps/plugin-updater";

vi.mock("@tauri-apps/plugin-opener");
vi.mock("@tauri-apps/api/core");
vi.mock("@tauri-apps/plugin-process");
vi.mock("@tauri-apps/plugin-updater", () => ({
  check: vi.fn(),
  Update: vi.fn(),
}));

function createMockUpdate(
  overrides?: Partial<Pick<Update, "download" | "install">>,
): Update {
  return {
    version: "0.5.0",
    downloadAndInstall: vi.fn(),
    download: vi.fn().mockResolvedValue(undefined),
    install: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as Update;
}

function pendingTask() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("UpdateDialog", () => {
  const mockOnClose = vi.fn();
  const mockOnIgnore = vi.fn();

  let mockUpdate: Update;

  const getDefaultProps = () => ({
    version: "0.5.0",
    body: "Release notes",
    update: mockUpdate,
    onClose: mockOnClose,
    onIgnore: mockOnIgnore,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdate = createMockUpdate();
    vi.mocked(relaunch).mockResolvedValue(undefined);
  });

  it("should render update dialog with version", () => {
    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    expect(
      screen.getByText(/有新版本可用|Update Available/),
    ).toBeInTheDocument();
    expect(screen.getByText(/0\.5\.0/)).toBeInTheDocument();
  });

  it("releases an idle update on unmount, including in StrictMode", async () => {
    const { unmount } = renderWithI18n(
      <StrictMode>
        <UpdateDialog {...getDefaultProps()} />
      </StrictMode>,
    );
    await act(async () => {});
    expect(mockUpdate.close).not.toHaveBeenCalled();
    unmount();
    await waitFor(() => expect(mockUpdate.close).toHaveBeenCalledOnce());
  });

  it("should call openUrl when view release button is clicked", async () => {
    vi.mocked(openUrl).mockResolvedValue(undefined);

    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    const viewButton = screen.getByRole("button", {
      name: /详情|View/,
    });
    fireEvent.click(viewButton);

    await waitFor(() => {
      expect(openUrl).toHaveBeenCalledWith(
        "https://github.com/qiyuey/bing-wallpaper-now/releases/tag/0.5.0",
      );
    });
  });

  it("should show install button", () => {
    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    expect(
      screen.getByRole("button", {
        name: /安装|Install/,
      }),
    ).toBeInTheDocument();
  });

  it("downloads the package before starting installation", async () => {
    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    const installButton = screen.getByRole("button", {
      name: /安装|Install/,
    });
    fireEvent.click(installButton);

    await waitFor(() => expect(mockUpdate.install).toHaveBeenCalledOnce());
    expect(mockUpdate.download).toHaveBeenCalledWith(expect.any(Function));
    expect(mockUpdate.download).toHaveBeenCalledBefore(
      vi.mocked(mockUpdate.install),
    );
    expect(mockUpdate.downloadAndInstall).not.toHaveBeenCalled();
  });

  it("should call relaunch after successful download and install", async () => {
    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    fireEvent.click(screen.getByRole("button", { name: /安装|Install/ }));

    await waitFor(() => {
      expect(relaunch).toHaveBeenCalled();
    });
  });

  it("should show error when download fails", async () => {
    mockUpdate = createMockUpdate({
      download: vi.fn().mockRejectedValue(new Error("Network error")),
    });

    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    fireEvent.click(screen.getByRole("button", { name: /安装|Install/ }));

    await waitFor(() => {
      expect(screen.getByText(/下载失败|Download failed/)).toBeInTheDocument();
    });
  });

  it("should clear progress state after download fails", async () => {
    let progressCallback: ((progress: DownloadEvent) => void) | undefined;

    mockUpdate = createMockUpdate({
      download: vi
        .fn()
        .mockImplementation((onEvent?: (progress: DownloadEvent) => void) => {
          progressCallback = onEvent;
          return new Promise((_resolve, reject) => {
            setTimeout(() => reject(new Error("Connection lost")), 50);
          });
        }),
    });

    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    fireEvent.click(screen.getByRole("button", { name: /安装|Install/ }));

    await waitFor(() => {
      expect(progressCallback).toBeDefined();
    });

    progressCallback!({ event: "Started", data: { contentLength: 100000 } });
    progressCallback!({ event: "Progress", data: { chunkLength: 75000 } });

    await waitFor(() => {
      expect(screen.getByText(/75%/)).toBeInTheDocument();
    });

    await waitFor(() => {
      expect(screen.getByText(/下载失败|Download failed/)).toBeInTheDocument();
      expect(screen.queryByText(/75%/)).not.toBeInTheDocument();
    });
  });

  it("should call invoke and callbacks when ignore button is clicked", async () => {
    vi.mocked(invoke).mockResolvedValue(undefined);

    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    const ignoreButton = screen.getByRole("button", {
      name: /忽略|Ignore/,
    });
    fireEvent.click(ignoreButton);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("add_ignored_update_version", {
        version: "0.5.0",
      });
    });
    expect(mockOnIgnore).toHaveBeenCalled();
    expect(mockOnClose).toHaveBeenCalled();
  });

  it("should close dialog when ignore fails", async () => {
    vi.mocked(invoke).mockRejectedValue(new Error("Failed"));

    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    const ignoreButton = screen.getByRole("button", {
      name: /忽略|Ignore/,
    });
    fireEvent.click(ignoreButton);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("add_ignored_update_version", {
        version: "0.5.0",
      });
    });
    expect(mockOnIgnore).not.toHaveBeenCalled();
    expect(mockOnClose).toHaveBeenCalled();
  });

  it("should call onClose when close button is clicked", () => {
    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    const closeButton = screen.getByRole("button", { name: /关闭|Close/ });
    fireEvent.click(closeButton);

    expect(mockOnClose).toHaveBeenCalled();
  });

  it("should handle openUrl error gracefully", async () => {
    vi.mocked(openUrl).mockRejectedValue(new Error("Failed to open URL"));

    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    const viewButton = screen.getByRole("button", {
      name: /详情|View/,
    });
    fireEvent.click(viewButton);

    await waitFor(() => {
      expect(openUrl).toHaveBeenCalled();
    });
  });

  it("should keep close button and show cancel button while downloading", async () => {
    mockUpdate = createMockUpdate({
      download: vi.fn().mockReturnValue(new Promise(() => {})),
    });

    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    fireEvent.click(screen.getByRole("button", { name: /安装|Install/ }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /关闭|Close/ }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /取消下载|Cancel Download/ }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /忽略|Ignore/ }),
      ).not.toBeInTheDocument();
    });
  });

  it("should call onClose when cancel download button is clicked during download", async () => {
    mockUpdate = createMockUpdate({
      download: vi.fn().mockReturnValue(new Promise(() => {})),
    });

    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    fireEvent.click(screen.getByRole("button", { name: /安装|Install/ }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /取消下载|Cancel Download/ }),
      ).toBeInTheDocument();
    });

    fireEvent.click(
      screen.getByRole("button", { name: /取消下载|Cancel Download/ }),
    );

    expect(mockOnClose).toHaveBeenCalled();
  });

  it("should call onClose when close button is clicked during download", async () => {
    mockUpdate = createMockUpdate({
      download: vi.fn().mockReturnValue(new Promise(() => {})),
    });

    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    fireEvent.click(screen.getByRole("button", { name: /安装|Install/ }));

    expect(await screen.findByRole("progressbar")).not.toHaveAttribute(
      "aria-valuenow",
    );

    const closeButton = screen.getByRole("button", { name: /关闭|Close/ });
    fireEvent.click(closeButton);

    expect(mockOnClose).toHaveBeenCalled();
  });

  it.each(["cancel", "close", "Escape", "unmount"])(
    "does not install after %s, even when download finishes later",
    async (action) => {
      const task = pendingTask();
      vi.mocked(mockUpdate.download).mockReturnValue(task.promise);
      const { unmount } = renderWithI18n(
        <UpdateDialog {...getDefaultProps()} />,
      );
      fireEvent.click(screen.getByRole("button", { name: /安装|Install/ }));

      if (action === "unmount") {
        unmount();
      } else if (action === "Escape") {
        fireEvent.keyDown(window, { key: "Escape" });
      } else {
        const name =
          action === "cancel" ? /取消下载|Cancel Download/ : /关闭|Close/;
        fireEvent.click(screen.getByRole("button", { name }));
      }
      if (action !== "unmount") expect(mockOnClose).toHaveBeenCalledOnce();
      expect(mockUpdate.close).not.toHaveBeenCalled();
      await act(async () => {
        task.resolve();
        await task.promise;
      });
      expect(mockUpdate.install).not.toHaveBeenCalled();
      expect(mockUpdate.downloadAndInstall).not.toHaveBeenCalled();
      expect(relaunch).not.toHaveBeenCalled();
      expect(mockUpdate.close).toHaveBeenCalledOnce();
    },
  );

  it("keeps installation and restart non-dismissible", async () => {
    const task = pendingTask();
    vi.mocked(mockUpdate.install).mockReturnValue(task.promise);
    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);
    fireEvent.click(screen.getByRole("button", { name: /安装|Install/ }));
    await screen.findByText(/正在安装|Installing/);
    expect(screen.getByRole("button", { name: /关闭|Close/ })).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: /取消下载|Cancel Download/ }),
    ).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent(
      screen.getByRole("dialog"),
      new Event("cancel", { cancelable: true }),
    );
    expect(mockOnClose).not.toHaveBeenCalled();
    expect(relaunch).not.toHaveBeenCalled();
    await act(async () => {
      task.resolve();
      await task.promise;
    });
    expect(relaunch).toHaveBeenCalledOnce();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(mockOnClose).not.toHaveBeenCalled();
  });

  it("reports installation errors separately and allows retry", async () => {
    vi.mocked(mockUpdate.install).mockRejectedValueOnce(
      new Error("Access denied"),
    );
    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);
    fireEvent.click(screen.getByRole("button", { name: /安装|Install/ }));
    const error = await screen.findByRole("alert");
    expect(error.textContent).toMatch(/安装失败|Installation failed/);
    expect(relaunch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /安装|Install/ }));
    await waitFor(() => expect(relaunch).toHaveBeenCalledOnce());
  });

  it("only offers cancellation while downloading", async () => {
    mockUpdate = createMockUpdate({
      download: vi.fn().mockReturnValue(new Promise(() => {})),
    });

    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    fireEvent.click(screen.getByRole("button", { name: /安装|Install/ }));

    expect(screen.queryByRole("button", { name: /详情|View/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /安装|Install/ })).toBeNull();
    expect(
      screen.getByRole("button", { name: /取消下载|Cancel Download/ }),
    ).toBeEnabled();
  });

  it("should show downloading status text when download starts", async () => {
    mockUpdate = createMockUpdate({
      download: vi.fn().mockReturnValue(new Promise(() => {})),
    });

    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    fireEvent.click(screen.getByRole("button", { name: /安装|Install/ }));

    await waitFor(() => {
      const statusTexts = screen.getAllByText(/下载中|Downloading/);
      expect(statusTexts.length).toBeGreaterThanOrEqual(1);
      const statusParagraph = statusTexts.find((el) => el.tagName === "P");
      expect(statusParagraph).toBeInTheDocument();
    });
  });

  it("should show download progress via event callback", async () => {
    let progressCallback: ((progress: DownloadEvent) => void) | undefined;

    mockUpdate = createMockUpdate({
      download: vi
        .fn()
        .mockImplementation((onEvent?: (progress: DownloadEvent) => void) => {
          progressCallback = onEvent;
          return new Promise(() => {});
        }),
    });

    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    fireEvent.click(screen.getByRole("button", { name: /安装|Install/ }));

    await waitFor(() => {
      expect(progressCallback).toBeDefined();
    });

    progressCallback!({ event: "Started", data: { contentLength: 100000 } });
    progressCallback!({ event: "Progress", data: { chunkLength: 50000 } });

    await waitFor(() => {
      expect(screen.getByText(/50%/)).toBeInTheDocument();
      expect(screen.getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "50",
      );
    });
  });

  it("should show restarting status after installation", async () => {
    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);

    fireEvent.click(screen.getByRole("button", { name: /安装|Install/ }));

    await waitFor(() => {
      expect(
        screen.getByText(/已安装，正在重启|Update installed, restarting/),
      ).toBeInTheDocument();
    });
  });

  it("offers only a restart retry when the package is already installed", async () => {
    vi.mocked(relaunch).mockRejectedValueOnce(new Error("Relaunch failed"));
    renderWithI18n(<UpdateDialog {...getDefaultProps()} />);
    fireEvent.click(screen.getByRole("button", { name: /安装|Install/ }));
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /重启失败|Restart failed/,
    );
    expect(screen.getByRole("button", { name: /关闭|Close/ })).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: /安装|Install/ }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /重新启动|Restart/ }));
    await waitFor(() => expect(relaunch).toHaveBeenCalledTimes(2));
    expect(mockUpdate.install).toHaveBeenCalledOnce();
    expect(mockUpdate.download).toHaveBeenCalledOnce();
    expect(mockUpdate.close).toHaveBeenCalledOnce();
  });
});
