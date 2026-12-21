import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.E2E_PORT ?? 15490);
const host = process.env.E2E_HOST ?? "127.0.0.1";
const baseURL = `http://${host}:${port}`;

export default defineConfig({
  testDir: "./tests/e2e",
  outputDir: "test-results/e2e",
  timeout: 30_000,
  expect: {
    timeout: 10_000,
  },
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  updateSnapshots: "none",
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  reporter: [
    ["list"],
    ["html", { outputFolder: "playwright-report", open: "never" }],
  ],
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
    viewport: { width: 1280, height: 800 },
  },
  webServer: {
    command: `npm exec -- vite --host ${host} --port ${port} --strictPort --clearScreen false`,
    url: baseURL,
    timeout: 120_000,
    reuseExistingServer: false,
  },
  projects: [
    {
      name: "chromium",
      testIgnore: "**/visual*.spec.ts",
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "visual",
      testMatch: "**/visual*.spec.ts",
      use: { ...devices["Desktop Chrome"], timezoneId: "UTC" },
      expect: {
        toHaveScreenshot: { animations: "disabled", maxDiffPixels: 50 },
      },
    },
  ],
});
