import { expect, test } from "@playwright/test";
import { getTauriCalls, installTauriMock } from "./tauri-mock";
import { expectPageNotBlank } from "./visual";

test.describe("Bing Wallpaper Now web shell", () => {
  test.beforeEach(async ({ page }) => {
    await installTauriMock(page);
  });

  test("renders the startup screen without a blank window", async ({
    page,
  }, testInfo) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") {
        consoleErrors.push(message.text());
      }
    });
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto("/");

    await expect(
      page.getByRole("heading", { name: /Bing Wallpaper\s*Now/i }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Refresh" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
    await expect(page.getByText("E2E Alpine Lake")).toBeVisible();
    await expectPageNotBlank(page, testInfo);

    const calls = await getTauriCalls(page);
    expect(calls.some((call) => call.cmd === "mark_frontend_ready")).toBe(true);
    expect(calls.some((call) => call.cmd === "report_frontend_error")).toBe(
      false,
    );
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("keeps wallpaper card info highlighted when entering from bottom edge", async ({
    page,
  }) => {
    await page.goto("/");

    const title = page.getByRole("heading", { name: "E2E Alpine Lake" });
    await expect(title).toBeVisible();

    const info = title.locator("xpath=..");
    const card = info.locator("xpath=..");
    const shell = card.locator("xpath=..");
    const box = await shell.boundingBox();

    if (!box) {
      throw new Error("Wallpaper card shell was not laid out");
    }

    const baseInfoBackground = await info.evaluate(
      (element) => getComputedStyle(element).backgroundColor,
    );
    const x = box.x + box.width / 2;
    await page.mouse.move(x, box.y + box.height + 24);
    await page.mouse.move(x, box.y + box.height - 1, { steps: 8 });

    await expect
      .poll(async () => shell.evaluate((element) => element.matches(":hover")))
      .toBe(true);
    await expect
      .poll(
        async () =>
          info.evaluate((element) => getComputedStyle(element).backgroundColor),
        {
          message:
            "wallpaper card info background should stay highlighted on hover",
        },
      )
      .not.toBe(baseInfoBackground);
  });

  test("opens settings and renders persisted state", async ({
    page,
  }, testInfo) => {
    await page.goto("/");

    await page.getByRole("button", { name: "Settings" }).click();

    await expect(
      page.getByRole("heading", { name: /^Settings$/ }),
    ).toBeVisible();
    await expect(page.getByLabel("Launch at Startup")).toBeVisible();
    await expect(page.getByText("Wallpaper Market")).toBeVisible();
    await expect(page.getByText("2 wallpapers")).toBeVisible();
    await expectPageNotBlank(page, testInfo);

    const calls = await getTauriCalls(page);
    expect(calls.some((call) => call.cmd === "get_wallpaper_data_stats")).toBe(
      true,
    );
    expect(calls.some((call) => call.cmd === "report_frontend_error")).toBe(
      false,
    );
  });

  test("confirms notification previews without moving other settings", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 520, height: 580 });
    await page.goto("/");
    await page.getByRole("button", { name: "Settings" }).click();
    const dialog = page.getByRole("dialog");
    const preview = dialog.getByRole("button", {
      name: "Preview",
      exact: true,
    });
    const appearance = dialog.getByRole("heading", { name: "Appearance" });
    const layout = () =>
      appearance.evaluate((el) => (el as HTMLElement).offsetTop);
    const before = await layout();
    const width = await preview.evaluate(
      (el) => (el as HTMLElement).offsetWidth,
    );
    await preview.click();
    const sent = dialog.getByRole("button", { name: "Sent", exact: true });
    await expect(sent).toBeVisible();
    await expect(sent.locator("svg")).toBeVisible();
    expect(await sent.evaluate((el) => (el as HTMLElement).offsetWidth)).toBe(
      width,
    );
    expect(await layout()).toBe(before);
    await expect(preview).toBeEnabled();
    expect(await layout()).toBe(before);
    const calls = await getTauriCalls(page);
    expect(
      calls.filter((call) => call.cmd === "send_test_wallpaper_notification"),
    ).toHaveLength(1);
    expect(calls.some((call) => call.cmd === "update_settings")).toBe(false);
  });

  test("previews locally and applies from the selected directory without restarting", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 520, height: 580 });
    await page.goto("/");
    const preview = page.getByRole("button", {
      name: /Preview wallpaper .*Alpine/,
    });
    await preview.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("img")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(preview).toBeFocused();
    await page.getByRole("button", { name: "Settings" }).click();
    await dialog.getByRole("button", { name: "Change", exact: true }).click();
    await expect(dialog.getByText("/tmp/selected-wallpapers")).toBeVisible();
    await page.keyboard.press("Escape");
    await page
      .getByRole("button", { name: "Set Wallpaper", exact: true })
      .first()
      .click();
    await expect(page.getByText("Current wallpaper")).toBeVisible();
    const calls = await getTauriCalls(page);
    expect(
      calls.filter((call) => call.cmd === "set_desktop_wallpaper"),
    ).toEqual([
      {
        cmd: "set_desktop_wallpaper",
        args: {
          filePath:
            "/tmp/selected-wallpapers/20260708_zh-CN_1234567890abcdef.jpg",
        },
      },
    ]);
    expect(calls.some((call) => call.cmd === "plugin:opener|open_url")).toBe(
      false,
    );
  });

  test("switches same-day images with the market without starting another network sync", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Settings" }).click();
    await page
      .getByRole("combobox", { name: "Wallpaper Market" })
      .selectOption("ja-JP");
    await expect(
      page.getByRole("combobox", { name: "Wallpaper Market" }),
    ).toHaveValue("ja-JP");
    await page.keyboard.press("Escape");
    await page
      .getByRole("button", { name: "Set Wallpaper", exact: true })
      .first()
      .click();
    await expect(page.getByText("Current wallpaper")).toBeVisible();
    const calls = await getTauriCalls(page);
    expect(
      calls.find((call) => call.cmd === "set_desktop_wallpaper")?.args,
    ).toEqual({
      filePath:
        "/tmp/bing-wallpaper-now-e2e/20260708_ja-JP_1234567890abcdef.jpg",
    });
    expect(calls.find((call) => call.cmd === "force_update")).toBeUndefined();
  });
});
