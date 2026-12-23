import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { dev } from "astro";
import { createClient } from "@libsql/client";
import siteConfig from "../../astro.config.mjs";
import { daysFromNow, gathering, organizerDid, organizerSession, smokeOrigin } from "./fixtures.mjs";

const directory = await mkdtemp(join(tmpdir(), "devrelish-smoke-"));
const databaseUrl = pathToFileURL(join(directory, "site.db")).href;
const origin = new URL(smokeOrigin);

try {
  Object.assign(process.env, {
    ASTRO_DB_REMOTE_URL: databaseUrl,
    ASTRO_DB_APP_TOKEN: "local-fixture",
    // Astro DB uses its libSQL client in this mode, including for file URLs.
    ASTRO_INTERNAL_TEST_REMOTE: "1",
    PUBLIC_URL: smokeOrigin,
    RESEND_API_KEY: "local-fixture",
  });

  const migration = spawnSync(process.execPath, ["scripts/push-db-schema.mjs"], { stdio: "inherit" });
  if (migration.status !== 0) throw migration.error ?? new Error("Could not migrate the smoke test database.");

  const db = createClient({ url: databaseUrl });
  try {
    await db.batch([
      {
        sql: "INSERT INTO Groups (id, name, slug, description, contactEmail, managerId) VALUES (?, ?, ?, ?, ?, ?)",
        args: ["smoke-group", "Smoke Test Community", "smoke-community", "A local fixture group.", "organizer@example.test", organizerDid],
      },
      {
        sql: "INSERT INTO AppUser (did, handle, displayName, groupId) VALUES (?, ?, ?, ?)",
        args: [organizerDid, "organizer.example.test", "Smoke Organizer", "smoke-group"],
      },
      {
        sql: "INSERT INTO AppSession (id, did, expiresAt) VALUES (?, ?, ?)",
        args: [organizerSession, organizerDid, daysFromNow(1)],
      },
      {
        sql: "INSERT INTO Meetups (id, groupId, title, description, date, time, mode, joinUrl, capacity) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        args: [gathering.id, "smoke-group", gathering.title, "A workshop for community members.", daysFromNow(7), "18:00", "virtual", gathering.joinUrl, 1],
      },
    ], "write");
  } finally {
    db.close();
  }

  const server = await dev({
    ...siteConfig,
    configFile: false,
    adapter: undefined,
    cacheDir: join(directory, "astro-cache"),
    server: { host: origin.hostname, port: Number(origin.port) },
    vite: { ...siteConfig.vite, envDir: false, cacheDir: join(directory, "vite-cache") },
  });

  try {
    await new Promise((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
  } finally {
    await server.stop();
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
