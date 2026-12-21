import { expect, test, type Page } from "@playwright/test";
import {
  emitTauriEvent,
  finishTauriCommand,
  getTauriCalls,
  installTauriMock,
} from "./tauri-mock";

const alpine = "20260708_zh-CN_1234567890abcdef.jpg";
const alpinePath = `/tmp/bing-wallpaper-now-e2e/${alpine}`;

async function argsFor(page: Page, command: string) {
  return (await getTauriCalls(page))
    .filter(({ cmd }) => cmd === command)
    .map(({ args }) => args);
}

test("keeps the gallery visible and suppresses duplicate requests while refreshing", async ({
  page,
}) => {
  await installTauriMock(page, { hold: "force_update" });
  await page.goto("/");
  await expect(page.getByText("E2E Alpine Lake")).toBeVisible();
  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  await refresh.click();
  await expect(refresh).toBeDisabled();
  await expect(page.getByRole("main").getByRole("img")).toHaveCount(2);
  await refresh.evaluate((btn) => (btn as HTMLButtonElement).click());
  await finishTauriCommand(page);
  await expect(refresh).toBeEnabled();
  expect(await argsFor(page, "force_update")).toHaveLength(1);
});

test("refreshes an empty library and enables preview only when its market image arrives", async ({
  page,
}) => {
  await installTauriMock(page, { emptyLibrary: true, missingImages: [alpine] });
  await page.goto("/");
  await expect(page.getByText("No wallpapers", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Refresh Wallpaper" }).click();
  const preview = page.getByRole("button", {
    name: /Preview wallpaper .*Alpine/,
    includeHidden: true,
  });
  await expect(preview).toBeDisabled();
  await expect(
    page.getByRole("button", { name: /Preview wallpaper .*Desert/ }),
  ).toBeEnabled();
  await emitTauriEvent(
    page,
    "image-downloaded",
    alpine.replace("zh-CN", "ja-JP"),
  );
  await expect(preview).toBeDisabled();
  await emitTauriEvent(page, "image-downloaded", alpine);
  await expect(preview).toBeEnabled();
  const loadedImage = await preview.getByRole("img").getAttribute("src");
  expect(loadedImage).toContain("?retry=");
  await expect(page.getByRole("main")).toHaveCSS(
    "--ambient-bg",
    `url("${loadedImage}")`,
  );
  await preview.click();
  await expect(page.getByRole("dialog").getByRole("img")).toHaveJSProperty(
    "naturalWidth",
    1200,
  );
  expect(await argsFor(page, "force_update")).toHaveLength(1);
  expect(await argsFor(page, "set_desktop_wallpaper")).toHaveLength(0);
});

test("retries a failed image download without setting the desktop", async ({
  page,
}) => {
  await installTauriMock(page, {
    missingImages: [alpine],
    failOnce: { retry_wallpaper_download: "offline" },
  });
  await page.goto("/");
  const preview = page.getByRole("button", {
    name: /Preview wallpaper .*Alpine/,
    includeHidden: true,
  });
  await expect(preview).toBeDisabled();
  await emitTauriEvent(page, "image-download-failed", alpine);
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await retry.click();
  await expect(page.getByText("Load Failed")).toBeVisible();
  await retry.click();
  await expect(preview).toBeEnabled();
  await expect(preview.getByRole("img")).toHaveAttribute("src", /\?retry=1$/);
  expect(await argsFor(page, "retry_wallpaper_download")).toEqual([
    { filePath: alpinePath },
    { filePath: alpinePath },
  ]);
  expect(await argsFor(page, "set_desktop_wallpaper")).toHaveLength(0);
});

test("keeps the previous wallpaper on apply failure and reports success only after retry", async ({
  page,
}) => {
  await installTauriMock(page, {
    failOnce: { set_desktop_wallpaper: "access denied" },
  });
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: /Preview wallpaper .*Desert/ }),
  ).toBeEnabled();
  await emitTauriEvent(
    page,
    "current-wallpaper-changed",
    "/tmp/bing-wallpaper-now-e2e/20260707.jpg",
  );
  const current = page.getByText("Current wallpaper", { exact: true });
  await expect(current).toBeVisible();
  await page
    .getByRole("button", { name: "Set Wallpaper", exact: true })
    .click();
  const retry = page.getByRole("button", { name: "Failed · Retry" });
  await expect(retry).toBeEnabled();
  await expect(current).toBeVisible();
  const failure = { title: "Failed to set wallpaper", body: "access denied" };
  expect(await argsFor(page, "show_system_notification")).toEqual([failure]);
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(current).toHaveCount(1);
  await page
    .getByRole("button", { name: /Preview wallpaper .*Alpine/ })
    .click();
  await expect(
    page.getByRole("dialog").getByText("Current wallpaper"),
  ).toBeVisible();
  expect(await argsFor(page, "set_desktop_wallpaper")).toEqual([
    { filePath: alpinePath },
    { filePath: alpinePath },
  ]);
  expect(await argsFor(page, "show_system_notification")).toEqual([
    failure,
    { title: "Set Wallpaper", body: "Wallpaper set successfully" },
  ]);
});

test("persists tray-opened settings across reload without changing the market with the language", async ({
  page,
}) => {
  await installTauriMock(page);
  await page.goto("/");
  await expect(page.getByText("E2E Alpine Lake")).toBeVisible();
  await emitTauriEvent(page, "open-settings");
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Notify When New Wallpaper Arrives").check();
  await dialog.getByLabel("Auto Apply New Wallpaper").uncheck();
  await dialog.getByText("Dark", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await dialog
    .getByRole("combobox", { name: "Wallpaper Market" })
    .selectOption("ja-JP");
  await dialog.getByText("中文", { exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "设置" })).toBeVisible();
  expect(await argsFor(page, "update_settings")).toHaveLength(5);

  await page.reload();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await expect(dialog.getByLabel("发现新壁纸时通知")).toBeChecked();
  await expect(dialog.getByLabel("自动应用新壁纸")).not.toBeChecked();
  await expect(dialog.getByRole("radio", { name: "深色" })).toBeChecked();
  await expect(dialog.getByLabel("壁纸市场")).toHaveValue("ja-JP");
  expect(await argsFor(page, "update_settings")).toHaveLength(0);
});

test("applies the returned market image while keeping the selected market", async ({
  page,
}) => {
  await installTauriMock(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).click();
  const market = page.getByRole("combobox", { name: "Wallpaper Market" });
  await expect(market).toHaveValue("zh-CN");
  await emitTauriEvent(page, "mkt-status-changed", {
    requested_mkt: "zh-CN",
    effective_mkt: "ja-JP",
    is_mismatch: true,
  });
  await emitTauriEvent(page, "wallpaper-updated");
  await expect(market).toHaveAccessibleDescription(
    "You chose zh-CN. Bing returned ja-JP wallpapers.",
  );
  await page.getByRole("button", { name: "Dismiss market notice" }).click();
  await expect(market).toBeFocused();
  await expect(market).toHaveValue("zh-CN");
  await page.keyboard.press("Escape");
  await expect(page.getByText(/Market: Japan/)).toBeVisible();
  await page
    .getByRole("button", { name: /Preview wallpaper .*Alpine/ })
    .click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Set Wallpaper" })
    .click();
  await expect(
    page.getByRole("dialog").getByText("Current wallpaper"),
  ).toBeVisible();
  expect(await argsFor(page, "set_desktop_wallpaper")).toEqual([
    { filePath: alpinePath.replace("zh-CN", "ja-JP") },
  ]);
  expect(await argsFor(page, "update_settings")).toHaveLength(0);
});

test("retries an unsuccessful notification preview without changing preferences", async ({
  page,
}) => {
  await installTauriMock(page, {
    failOnce: { send_test_wallpaper_notification: "No local image" },
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Preview", exact: true }).click();
  const retry = dialog.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toHaveAttribute("title", /No local image/);
  await expect(dialog.getByRole("status")).toContainText("No local image");
  await retry.click();
  await expect(
    dialog.getByRole("button", { name: "Sent", exact: true }),
  ).toBeDisabled();
  await expect(
    dialog.getByLabel("Notify When New Wallpaper Arrives"),
  ).not.toBeChecked();
  expect(await argsFor(page, "send_test_wallpaper_notification")).toHaveLength(
    2,
  );
  expect(await argsFor(page, "update_settings")).toHaveLength(0);
});

test("repairs a missing wallpaper in the background and restores the preview", async ({
  page,
}) => {
  await page.setViewportSize({ width: 520, height: 580 });
  await installTauriMock(page, {
    missingImages: [alpine],
    hold: "repair_wallpapers",
  });
  await page.goto("/");
  const preview = page.getByRole("button", {
    name: /Preview wallpaper .*Alpine/,
    includeHidden: true,
  });
  await expect(preview).toBeDisabled();
  await emitTauriEvent(page, "image-download-failed", alpine);
  await expect(
    page.getByRole("button", { name: "Retry", exact: true }),
  ).toBeEnabled();
  const settings = page.getByRole("button", { name: "Settings" });
  await settings.click();
  const dialog = page.getByRole("dialog");
  const repair = dialog.getByRole("button", { name: "Repair", exact: true });
  await expect(repair).toHaveAccessibleDescription(
    /Check this library.*internet access.*originals are kept/,
  );
  const buttons = dialog.getByRole("button", {
    name: /^(Import|Export|Repair)$/,
  });
  const layout = await buttons.evaluateAll((elements) =>
    elements.map((el) => ({
      top: el.getBoundingClientRect().top,
      width: el.clientWidth,
    })),
  );
  expect(layout).toHaveLength(3);
  expect(layout[0]).toEqual(layout[1]);
  expect(layout[1]).toEqual(layout[2]);
  await repair.click();
  const busy = dialog.getByRole("button", { name: "Repairing…" });
  await expect(busy).toBeDisabled();
  await expect(busy).toHaveAttribute("aria-busy", "true");
  expect(await busy.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await emitTauriEvent(page, "wallpaper-repair-progress", {
    completed: 0,
    total: 1,
  });
  const progress = dialog.getByRole("progressbar");
  await expect(progress).toHaveAttribute("aria-valuetext", "Repairing 0/1");
  await expect(dialog.getByText("0/1")).toBeVisible();
  await page.keyboard.press("Escape");
  await settings.click();
  await expect(progress).toHaveAttribute("aria-valuetext", "Repairing 0/1");
  await expect(busy).toBeDisabled();
  for (const name of ["Import", "Export", "Change"]) {
    await expect(
      dialog.getByRole("button", { name, exact: true }),
    ).toBeDisabled();
  }
  await expect(dialog.getByLabel("Wallpaper Market")).toBeDisabled();
  await finishTauriCommand(page);
  await expect(dialog.getByText("1 recovered")).toHaveAttribute(
    "role",
    "status",
  );
  await expect(progress).toHaveCount(0);
  await expect(repair).toBeEnabled();
  await dialog
    .getByRole("button", { name: "Show wallpaper statistics" })
    .click();
  await expect(dialog.getByText("2 wallpapers")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(preview).toBeEnabled();
  await preview.click();
  await expect(dialog.getByRole("img")).toHaveJSProperty("naturalWidth", 1200);
  expect(await argsFor(page, "repair_wallpapers")).toHaveLength(1);
  expect((await argsFor(page, "get_local_wallpapers")).at(-1)).toEqual({
    enqueueMissing: false,
  });
  expect(await argsFor(page, "plugin:dialog|open")).toHaveLength(0);
  expect(await argsFor(page, "set_desktop_wallpaper")).toHaveLength(0);
  expect(await argsFor(page, "update_settings")).toHaveLength(0);
});

test("reports the repair error inline and lets the user retry", async ({
  page,
}) => {
  await installTauriMock(page, {
    failOnce: { repair_wallpapers: "CORRUPT_INDEX" },
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog");
  const repair = dialog.getByRole("button", { name: "Repair", exact: true });
  await repair.click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "Cannot repair a damaged library index.",
  );
  await repair.click();
  await expect(dialog.getByText("No repairs needed")).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  expect(await argsFor(page, "repair_wallpapers")).toHaveLength(2);
});

test("imports into the live gallery and flags partially copied exports", async ({
  page,
}) => {
  await installTauriMock(page, {
    emptyLibrary: true,
    failOnce: { import_wallpapers: "NO_DATA" },
    exportFailures: 1,
    hold: "export_wallpapers",
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("0 wallpapers")).toBeVisible();
  const importButton = dialog.getByRole("button", {
    name: "Import",
    exact: true,
  });
  await importButton.click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "No importable data found in the selected directory",
  );
  await importButton.click();
  await expect(
    dialog.getByRole("status").filter({ hasText: "2 added" }),
  ).toHaveText("2 added · 0 updated · 2 copied");
  await dialog
    .getByRole("button", { name: "Show wallpaper statistics" })
    .click();
  await expect(dialog.getByText(/2 wallpapers/)).toBeVisible();
  await dialog.getByRole("button", { name: "Export", exact: true }).click();
  await expect(importButton).toBeDisabled();
  await expect(
    dialog.getByRole("button", { name: "Repair", exact: true }),
  ).toBeDisabled();
  await finishTauriCommand(page);
  await expect(dialog.getByRole("alert")).toContainText("1 failed to copy");
  await expect(importButton).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("main").getByRole("img")).toHaveCount(2);
  expect(await argsFor(page, "import_wallpapers")).toEqual([
    { sourceDir: "/tmp/selected-wallpapers" },
    { sourceDir: "/tmp/selected-wallpapers" },
  ]);
  expect(await argsFor(page, "export_wallpapers")).toEqual([
    { targetDir: "/tmp/selected-wallpapers" },
  ]);
});

test("tray checks bring the current update forward and cancellation discards late bytes", async ({
  page,
}) => {
  await installTauriMock(page, {
    updateVersion: "2.0.0",
    hold: "plugin:updater|download",
  });
  await page.goto("/");
  await expect(page.getByText("E2E Alpine Lake")).toBeVisible();
  await emitTauriEvent(page, "tray-check-updates");
  const dialog = page.getByRole("dialog", { name: "Update Available" });
  await expect(dialog).toContainText("2.0.0");
  expect(await argsFor(page, "is_version_ignored")).toEqual([
    { version: "2.0.0" },
  ]);
  await dialog.getByRole("button", { name: "Install" }).click();
  await expect(dialog.getByRole("progressbar")).toHaveAttribute(
    "aria-valuenow",
    "40",
  );
  await emitTauriEvent(page, "tray-check-updates");
  await expect.poll(() => argsFor(page, "show_main_window")).toHaveLength(2);
  expect(await argsFor(page, "plugin:updater|check")).toHaveLength(1);
  await dialog.getByRole("button", { name: "Cancel Download" }).click();
  await expect(dialog).toHaveCount(0);
  await finishTauriCommand(page);
  // The plugin closes both the downloaded bytes and the original update handle.
  await expect
    .poll(() => argsFor(page, "plugin:resources|close"))
    .toEqual([{ rid: 2 }, { rid: 1 }]);
  expect(await argsFor(page, "plugin:updater|install")).toHaveLength(0);
  expect(await argsFor(page, "plugin:process|restart")).toHaveLength(0);
});

test("a startup update can recover from download, installation and restart failures", async ({
  page,
}) => {
  await page.clock.install();
  await installTauriMock(page, {
    updateVersion: "2.0.0",
    failOnce: {
      "plugin:updater|download": "connection lost",
      "plugin:updater|install": "not enough space",
      "plugin:process|restart": "launch failed",
    },
  });
  await page.goto("/");
  await expect(page.getByText("E2E Alpine Lake")).toBeVisible();
  await page.clock.fastForward(60_000);
  const dialog = page.getByRole("dialog", { name: "Update Available" });
  const install = dialog.getByRole("button", { name: "Install" });
  const alert = dialog.getByRole("alert");
  await install.click();
  await expect(alert).toContainText("Download failed");
  expect(await argsFor(page, "show_main_window")).toHaveLength(0);
  expect(await argsFor(page, "plugin:updater|install")).toHaveLength(0);
  await install.click();
  await expect(alert).toContainText("Installation failed");
  expect(await argsFor(page, "plugin:process|restart")).toHaveLength(0);
  await install.click();
  await expect(alert).toContainText("Restart failed");
  await dialog.getByRole("button", { name: "Restart", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText("restarting");
  await expect(alert).toHaveCount(0);
  expect(await argsFor(page, "plugin:process|restart")).toHaveLength(2);
  expect(await argsFor(page, "plugin:updater|download")).toHaveLength(3);
  expect(await argsFor(page, "plugin:updater|install")).toEqual([
    { updateRid: 1, bytesRid: 2 },
    { updateRid: 1, bytesRid: 3 },
  ]);
});
