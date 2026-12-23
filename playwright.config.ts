import { defineConfig, devices } from "@playwright/test";
import { smokeOrigin } from "./test/e2e/fixtures.mjs";

export default defineConfig({
  testDir: "./test/e2e",
  workers: 1,
  reporter: process.env.CI ? "github" : "list",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: smokeOrigin,
    trace: "retain-on-failure",
  },
  webServer: {
    command: "node test/e2e/server.mjs",
    url: `${smokeOrigin}/api/health`,
    timeout: 60_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
  },
});
