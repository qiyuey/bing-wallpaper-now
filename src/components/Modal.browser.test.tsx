import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { act, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import type { Update } from "@tauri-apps/plugin-updater";
import { ThemeProvider } from "../contexts/ThemeContext";
import { renderWithI18n } from "../test/browser-utils";
import { About } from "./About";
import { Settings } from "./Settings";
import { UpdateDialog } from "./UpdateDialog";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn() }));

function Fixture({
  update,
  onApply,
}: {
  update?: Update;
  onApply: () => void;
}) {
  const [visible, setVisible] = useState(false);
  const close = () => setVisible(false);
  return (
    <ThemeProvider>
      <button onClick={() => setVisible(true)}>Open</button>
      <button onClick={onApply}>Apply Wallpaper</button>
      {visible &&
        (update ? (
          <UpdateDialog version="2.0.0" update={update} onClose={close} />
        ) : (
          <Settings onClose={close} />
        ))}
    </ThemeProvider>
  );
}

describe("Modal keyboard navigation", () => {
  it("keeps Tab and Enter in settings and restores focus after Escape", async () => {
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "get_settings")
        return { language: "zh-CN", resolved_language: "zh-CN" };
      if (command === "get_supported_mkts") return [];
      return null;
    });
    const onApply = vi.fn();
    renderWithI18n(<Fixture onApply={onApply} />);
    const opener = screen.getByRole("button", { name: "Open" });
    await userEvent.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "设置" });
    expect(dialog.matches(":modal")).toBe(true);
    expect(screen.getByRole("button", { name: "关闭" })).toHaveFocus();
    await userEvent.keyboard("{Tab}{Enter}");
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(onApply).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(opener).toHaveFocus());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("shows keyboard focus on the selected segment of each named group", async () => {
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "get_settings")
        return {
          language: "zh-CN",
          resolved_language: "zh-CN",
          theme: "system",
        };
      if (command === "get_supported_mkts") return [];
      return null;
    });
    renderWithI18n(<Fixture onApply={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    const theme = await screen.findByRole("radiogroup", { name: "主题" });
    const language = screen.getByRole("radiogroup", { name: "语言" });
    await userEvent.keyboard("{Tab}{Tab}{Tab}{Tab}{Tab}");
    expect(theme.querySelector("input:checked")).toHaveFocus();
    expect(
      getComputedStyle(document.activeElement!.closest("label")!).outlineStyle,
    ).toBe("solid");
    await userEvent.keyboard("{Tab}");
    expect(language.querySelector("input:checked")).toHaveFocus();
  });

  it("keeps long updater errors collapsed and readable on demand", async () => {
    const details = "path".repeat(320);
    const update = {
      download: vi.fn(async () => {
        throw new Error(details);
      }),
      close: vi.fn(async () => {}),
    } as unknown as Update;
    renderWithI18n(<Fixture onApply={vi.fn()} update={update} />);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    await userEvent.click(screen.getByRole("button", { name: "安装" }));
    const alert = await screen.findByRole("alert");
    const raw = screen.getByText(details);
    expect(raw).not.toBeVisible();
    await userEvent.click(screen.getByText("下载失败"));
    expect(raw).toBeVisible();
    expect(raw.scrollWidth).toBeLessThanOrEqual(raw.clientWidth);
    expect(raw.scrollHeight).toBeGreaterThan(raw.clientHeight);
    expect(alert.clientHeight).toBeLessThan(160);
    expect(screen.getByRole("button", { name: "安装" })).toBeEnabled();
  });

  it("keeps an About dialog above its caller until dismissed", async () => {
    const onClose = vi.fn();
    renderWithI18n(<About version="1.0" onClose={onClose} />);
    const dialog = screen.getByRole("dialog", { name: "关于" });
    await userEvent.keyboard("{Tab}");
    expect(dialog.querySelector("a")).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("cancels a pending download with Escape and restores focus", async () => {
    let done!: () => void;
    const pending = new Promise<void>((resolve) => {
      done = resolve;
    });
    const update = {
      download: vi.fn(() => pending),
      install: vi.fn(),
      close: vi.fn(async () => {}),
    } as unknown as Update;
    renderWithI18n(<Fixture onApply={vi.fn()} update={update} />);
    const opener = screen.getByRole("button", { name: "Open" });
    await userEvent.click(opener);
    await userEvent.click(screen.getByRole("button", { name: "安装" }));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(opener).toHaveFocus());
    await act(async () => {
      done();
      await pending;
    });
    expect(update.install).not.toHaveBeenCalled();
    expect(update.close).toHaveBeenCalledOnce();
  });

  it("does not dismiss a running installation with Escape", async () => {
    const update = {
      download: vi.fn(async () => {}),
      install: vi.fn(() => new Promise(() => {})),
      close: vi.fn(async () => {}),
    } as unknown as Update;
    renderWithI18n(<Fixture onApply={vi.fn()} update={update} />);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    await userEvent.click(screen.getByRole("button", { name: "安装" }));
    await screen.findByText(/正在安装/);
    await userEvent.keyboard("{Escape}{Escape}");
    expect(screen.getByRole("dialog").matches(":modal")).toBe(true);
    expect(screen.getByRole("button", { name: "关闭" })).toBeDisabled();
  });
});
