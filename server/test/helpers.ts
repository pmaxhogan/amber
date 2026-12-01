import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type AmberApp } from "../src/app.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { openDb, type Db } from "../src/db/db.ts";
import { migrate } from "../src/db/migrate.ts";
import { findForge } from "../src/domain/forges.ts";
import { EventBus } from "../src/events.ts";
import { createConsoleLogger } from "../src/logging.ts";

/**
 * Shared fixtures for the server suite. Everything runs against a real
 * node:sqlite file with the real migrations applied: no db mocking, per the
 * testing section of the architecture doc.
 */

/** A well formed AES key for tests that need to store account secrets. */
export const TEST_SECRET_KEY = "a".repeat(64);

export interface TempDb {
  db: Db;
  dir: string;
  close(): void;
}

export function createTempDb(): TempDb {
  const dir = mkdtempSync(join(tmpdir(), "amber-db-"));
  const db = openDb(join(dir, "amber.db"));
  migrate(db, createConsoleLogger("silent"));
  return {
    db,
    dir,
    close(): void {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface TempApp {
  app: AmberApp;
  db: Db;
  config: Config;
  events: EventBus;
  dir: string;
  close(): Promise<void>;
}

/**
 * A full app in insecure mode (no Cloudflare Access), which is how the route
 * tests drive app.inject without minting a JWT for every call. Every request
 * is the admin unless it carries `asUser(email)` (helpers/accessFixtures.ts)
 * for an address listed in INSECURE_USER_EMAILS.
 */
export async function createTempApp(
  env: Record<string, string> = {},
  extra: {
    scheduler?: Parameters<typeof buildApp>[0]["scheduler"];
    pushSender?: Parameters<typeof buildApp>[0]["pushSender"];
    freeDiskBytes?: Parameters<typeof buildApp>[0]["freeDiskBytes"];
    /** The identity seams: a local JWKS, a scripted policy endpoint, a clock. */
    cfAccessGetKey?: Parameters<typeof buildApp>[0]["cfAccessGetKey"];
    accessPolicyFetch?: Parameters<typeof buildApp>[0]["accessPolicyFetch"];
    now?: () => number;
    /** Runs custom scripts without spawning a process. */
    scriptSandbox?: Parameters<typeof buildApp>[0]["scriptSandbox"];
    /** The forge providers fork backup asks, so no test reaches a forge. */
    forkSyncProviderFor?: Parameters<typeof buildApp>[0]["forkSyncProviderFor"];
  } = {},
): Promise<TempApp> {
  const dir = mkdtempSync(join(tmpdir(), "amber-app-"));
  const config = loadConfig({
    INSECURE_ALLOW_PUBLIC_ACCESS: "1",
    DATA_DIR: dir,
    AMBER_SECRET_KEY: TEST_SECRET_KEY,
    /**
     * Point the frontend at a directory that does not exist, so these tests
     * always describe an API-only app.
     *
     * Without this the default resolves to the repo's own web/dist, which is
     * present on a machine that has run a build and absent in CI, where only
     * the shared workspace is built. The route tests would then exercise two
     * different apps depending on where they ran: one with the SPA fallback
     * installed and one without. web.test.ts is the only place that opts into
     * a real dist, and it passes WEB_DIST_DIR explicitly.
     */
    WEB_DIST_DIR: join(dir, "no-frontend-here"),
    ...env,
  });
  const log = createConsoleLogger("silent");
  const db = openDb(config.dbPath);
  migrate(db, log);
  const events = new EventBus();
  const app = await buildApp({
    config,
    log,
    db,
    events,
    version: "9.9.9-test",
    ...(extra.scheduler === undefined ? {} : { scheduler: extra.scheduler }),
    ...(extra.pushSender === undefined ? {} : { pushSender: extra.pushSender }),
    ...(extra.freeDiskBytes === undefined ? {} : { freeDiskBytes: extra.freeDiskBytes }),
    ...(extra.cfAccessGetKey === undefined ? {} : { cfAccessGetKey: extra.cfAccessGetKey }),
    ...(extra.accessPolicyFetch === undefined
      ? {}
      : { accessPolicyFetch: extra.accessPolicyFetch }),
    ...(extra.now === undefined ? {} : { now: extra.now }),
    ...(extra.scriptSandbox === undefined ? {} : { scriptSandbox: extra.scriptSandbox }),
    ...(extra.forkSyncProviderFor === undefined
      ? {}
      : { forkSyncProviderFor: extra.forkSyncProviderFor }),
  });

  return {
    app,
    db,
    config,
    events,
    dir,
    async close(): Promise<void> {
      await app.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Insert a forge directly, for tests that only care about what hangs off it.
 *
 * Migration 003 already seeds github.com and gitlab.com, so an origin that is
 * spoken for is reused rather than retried against the identity index. A kind
 * that disagrees with the existing row is a mistake, not something to paper
 * over: a test wanting github.com classified as anything but 'github' has to
 * build that row itself rather than silently receiving the seeded one.
 */
export function seedForge(
  db: Db,
  host = "github.com",
  kind = "github",
  protocol = "https",
  port: number | null = null,
): number {
  const existing = findForge(db, protocol, host, port);
  if (existing !== undefined) {
    if (existing.kind !== kind) {
      throw new Error(
        `seedForge: ${protocol}://${host} already exists as kind '${existing.kind}', not '${kind}'`,
      );
    }
    return existing.id;
  }

  const now = Date.now();
  return db.run(
    "INSERT INTO forges (protocol, host, port, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    protocol,
    host,
    port,
    kind,
    now,
    now,
  ).lastInsertRowid;
}
