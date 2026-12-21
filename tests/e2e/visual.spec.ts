import { existsSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { translations } from "../../src/i18n/translations";
import { emitTauriEvent, installTauriMock } from "./tauri-mock";

// Render the app's reduced-motion layout before Chromium composites the dialogs.
test.use({ reducedMotion: "reduce" });

// The hosted image has different CJK glyph advances and transparency settings.
// Select a reviewed reference before comparison. Unaffected views share one PNG.
async function compareScreen(page: Page, name: string) {
  const runner = ["xcode-27", name];
  const useRunner =
    process.env.BWN_VISUAL_PROFILE === "xcode-27" &&
    existsSync(test.info().snapshotPath(...runner));
  await expect(page).toHaveScreenshot(useRunner ? runner : name);
}

const windows = {
  minimum: { width: 520, height: 580 },
  default: { width: 980, height: 720 },
  large: { width: 1280, height: 800 },
};

async function openGallery(
  page: Page,
  size: keyof typeof windows,
  language: keyof typeof translations,
  colorScheme: "light" | "dark",
) {
  await page.setViewportSize(windows[size]);
  await page.emulateMedia({ colorScheme });
  await installTauriMock(page, { language, updateVersion: "2.0.0" });
  await page.goto("/");
  const labels = translations[language];
  await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
  const apply = page.getByRole("button", {
    name: labels.setWallpaper,
    exact: true,
  });
  await expect(apply.first()).toBeEnabled();
  await expect(apply.nth(1)).toBeEnabled();
  return { labels, apply };
}

test("empty gallery and pending refresh at the minimum width", async ({
  page,
}) => {
  await page.setViewportSize(windows.minimum);
  await installTauriMock(page, {
    language: "zh-CN",
    emptyLibrary: true,
    hold: "force_update",
  });
  await page.goto("/");
  const main = page.getByRole("main");
  const refresh = main.getByRole("button", { name: "更新壁纸" });
  await expect(refresh).toBeEnabled();
  await compareScreen(page, "gallery-empty-minimum-zh-CN-light.png");
  await refresh.click();
  await expect(main.getByRole("status")).toHaveText("加载中...");
  await compareScreen(page, "gallery-loading-minimum-zh-CN-light.png");
});

test("failed download beside a usable wallpaper", async ({ page }) => {
  const missing = "20260707.jpg";
  await page.setViewportSize(windows.default);
  await page.emulateMedia({ colorScheme: "dark" });
  await installTauriMock(page, { missingImages: [missing] });
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Set Wallpaper" }),
  ).toBeEnabled();
  await expect(page.getByAltText("E2E Desert Dunes")).toHaveJSProperty(
    "complete",
    true,
  );
  await emitTauriEvent(page, "image-download-failed", missing);
  await expect(page.getByRole("button", { name: "Retry" })).toBeEnabled();
  await compareScreen(page, "gallery-error-default-en-US-dark.png");
});

for (const [size, language, theme] of [
  ["minimum", "en-US", "dark"],
  ["default", "zh-CN", "light"],
  ["large", "en-US", "light"],
] as const) {
  test(`gallery controls at ${size} size in ${language} ${theme}`, async ({
    page,
  }) => {
    const { labels, apply } = await openGallery(page, size, language, theme);
    // Leave the single-column view at the top. Wider views show both controls.
    if (size !== "minimum") {
      await apply.first().click();
      await expect(page.getByText(labels.currentWallpaper)).toBeVisible();
    }
    await apply.first().hover();
    await compareScreen(page, `gallery-${size}-${language}-${theme}.png`);
  });
}

async function openSettings(
  page: Page,
  size: keyof typeof windows,
  language: keyof typeof translations,
  colorScheme: "light" | "dark",
) {
  // App.tsx imports the version from package.json. Pin Vite's module to the
  // same version as the IPC fixture so release bumps don't change screenshots.
  await page.route("**/package.json*", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: 'export const version = "1.5.3";',
    }),
  );
  const { labels } = await openGallery(page, size, language, colorScheme);
  await page
    .getByRole("button", { name: labels.settings, exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("v1.5.3")).toBeVisible();
  return { labels, dialog };
}

test("settings after sending a notification at the minimum width", async ({
  page,
}) => {
  // The inline confirmation normally disappears after 2.5 seconds.
  await page.clock.install({ time: new Date("2026-07-08T15:00:00Z") });
  const { labels, dialog } = await openSettings(
    page,
    "minimum",
    "en-US",
    "dark",
  );
  const preview = dialog.getByRole("button", {
    name: labels.testWallpaperNotification,
    exact: true,
  });
  await expect(preview).toBeEnabled();
  await page.clock.pauseAt(new Date("2026-07-08T15:00:30Z"));
  await preview.click();
  await expect(
    dialog.getByRole("button", { name: labels.testWallpaperNotificationSent }),
  ).toBeVisible();
  await compareScreen(page, "settings-sent-minimum-en-US-dark.png");
});

test("settings with persisted market and storage details", async ({ page }) => {
  const { dialog } = await openSettings(page, "default", "zh-CN", "light");
  await expect(dialog.getByText("2 张壁纸")).toBeVisible();
  await compareScreen(page, "settings-default-zh-CN-light.png");
});

for (const [size, language, theme] of [
  ["minimum", "en-US", "light"],
  ["large", "zh-CN", "dark"],
] as const) {
  test(`preview at ${size} size in ${language} ${theme}`, async ({ page }) => {
    const { labels } = await openGallery(page, size, language, theme);
    await page
      .getByRole("button", {
        name: `${labels.previewWallpaper} · E2E Alpine Lake`,
      })
      .click();
    const dialog = page.getByRole("dialog", { name: "E2E Alpine Lake" });
    await expect(dialog.getByRole("img")).toBeVisible();
    if (size === "large") {
      await dialog.getByRole("button", { name: labels.setWallpaper }).click();
      await expect(dialog.getByText(labels.currentWallpaper)).toBeVisible();
    }
    await compareScreen(page, `preview-${size}-${language}-${theme}.png`);
  });
}

for (const [size, language, theme] of [
  ["minimum", "en-US", "light"],
  ["default", "zh-CN", "dark"],
] as const) {
  test(`update dialog at ${size} size in ${language} ${theme}`, async ({
    page,
  }) => {
    const { labels } = await openGallery(page, size, language, theme);
    await emitTauriEvent(page, "tray-check-updates");
    await expect(
      page.getByRole("dialog", { name: labels.updateAvailable }),
    ).toBeVisible();
    await compareScreen(page, `update-${size}-${language}-${theme}.png`);
  });
}
