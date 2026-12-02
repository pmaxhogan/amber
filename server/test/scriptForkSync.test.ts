import type { ScriptRun } from "@amber/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/db.ts";
import { EventBus } from "../src/events.ts";
import { createForkSyncService, type ForkSyncService } from "../src/forkSync/service.ts";
import { createConsoleLogger } from "../src/logging.ts";
import type { AccountSyncProvider, ForkLookup, RepoInfo } from "../src/providers/types.ts";
import type { SandboxInput } from "../src/scripts/sandbox.ts";
import { createScriptService, type ScriptService } from "../src/scripts/service.ts";
import { createTempDb, seedForge, type TempDb } from "./helpers.ts";

/**
 * A script's `forkSync`: what it plans, and that applying it goes through the
 * fork backup service, so a script cannot turn it on for a fork any more than
 * the admin's switch can. The sandbox is replaced by the output under test.
 */

let temp: TempDb;
let db: Db;
let clock: number;
let output: unknown;
let calls: SandboxInput[];
let info: Record<string, ForkLookup>;
let infoAsked: string[];
let forkSyncs: ForkSyncService;
let scripts: ScriptService;

const provider: AccountSyncProvider = {
  kind: "github",
  // eslint-disable-next-line require-yield
  async *listRepos() {
    throw new Error("not used");
  },
  // eslint-disable-next-line require-yield
  async *listForks() {
    throw new Error("not used");
  },
  async getRepoInfo(_context, path): Promise<RepoInfo> {
    infoAsked.push(path);
    return {
      fork: info[path] ?? { status: "unknown", rateLimited: false },
      isPrivate: false,
      sizeBytes: null,
      stars: null,
    };
  },
};

function build(options: { withForkSyncs?: boolean; github?: boolean } = {}): void {
  const log = createConsoleLogger("silent");
  const events = new EventBus();
  forkSyncs = createForkSyncService({
    db,
    log,
    events,
    secretKey: null,
    now: () => clock,
    providerFor: (kind) => (kind === "github" && options.github !== false ? provider : undefined),
  });
  scripts = createScriptService({
    db,
    log,
    events,
    now: () => clock,
    removeFiles: async () => undefined,
    sandbox: async (input) => {
      calls.push(input);
      return {
        ok: true,
        result: output,
        error: null,
        logs: "",
        logsTruncated: false,
        durationMs: 1,
      };
    },
    typecheck: async () => [],
    ...(options.withForkSyncs === false ? {} : { forkSyncs }),
  });
}

beforeEach(() => {
  temp = createTempDb();
  db = temp.db;
  clock = 1_000_000;
  output = null;
  calls = [];
  info = {};
  infoAsked = [];
  build();
});

afterEach(() => {
  temp.close();
});

async function newScript(): Promise<number> {
  const { script } = await scripts.create({
    name: "Forks",
    code: "export default () => {};",
    intervalMinutes: 60,
    enabled: false,
    removeEnabled: false,
  });
  return script.id;
}

async function run(scriptId: number, out: unknown): Promise<ScriptRun> {
  output = out;
  return scripts.run(scriptId, { trigger: "manual" });
}

function repoId(path: string): number {
  return db.get<{ id: number }>("SELECT id FROM repos WHERE path = ?", path)!.id;
}

function forkSyncRow(path: string) {
  return db.get<{ enabled: number; interval_minutes: number; max_forks: number }>(
    `SELECT enabled, interval_minutes, max_forks FROM fork_syncs
      WHERE repo_id = (SELECT id FROM repos WHERE path = ?)`,
    path,
  );
}

/** A repository that exists already, known to be a fork of `fork` when given. */
function seedRepo(path: string, scriptId: number | null, fork: string | null = null): number {
  const forgeId = seedForge(db);
  const id = db.run(
    `INSERT INTO repos (forge_id, path, display_name, slug, short_id, script_id, fork_known,
       fork_parent, owner_user_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, (SELECT id FROM users WHERE is_admin = 1), 1, 1)`,
    forgeId,
    path,
    path.split("/").pop() ?? path,
    path.replace("/", "-"),
    path.replace("/", "").slice(0, 8).padEnd(8, "0"),
    scriptId,
    fork,
  ).lastInsertRowid;
  return id;
}

describe("a script turning fork backup on", () => {
  it("adds a repository and turns fork backup on once the forge says it is not a fork", async () => {
    const id = await newScript();
    info["acme/tool"] = { status: "not_fork" };
    const result = await run(id, {
      upsert: [{ url: "https://github.com/acme/tool", forkSync: { enabled: true, maxForks: 50 } }],
    });

    expect(result.plan?.add).toEqual([
      {
        url: "https://github.com/acme/tool",
        paused: false,
        settings: {},
        forkSync: { enabled: true, maxForks: 50 },
      },
    ]);
    expect(result.applied).toEqual({ added: 1, updated: 0, removed: 0, failed: [] });
    expect(infoAsked).toEqual(["acme/tool"]);
    expect(forkSyncRow("acme/tool")).toEqual({
      enabled: 1,
      interval_minutes: 1440,
      max_forks: 50,
    });
    expect(forkSyncs.state(repoId("acme/tool")).forkSync?.nextRunAt).toBe(clock);

    // The script sees it, and the same output again changes nothing.
    const again = await run(id, {
      upsert: [{ url: "https://github.com/acme/tool", forkSync: { enabled: true, maxForks: 50 } }],
    });
    expect(calls.at(-1)?.mine).toMatchObject([
      { path: "acme/tool", forkSync: { enabled: true, intervalMinutes: 1440, maxForks: 50 } },
    ]);
    expect(again.plan).toMatchObject({ update: [], unchanged: 1 });
  });

  it("still adds a fork, but reports that fork backup was refused", async () => {
    const id = await newScript();
    info["someone/tool"] = { status: "fork", parent: "acme/tool" };
    const result = await run(id, {
      upsert: [{ url: "https://github.com/someone/tool", forkSync: true }],
    });

    expect(result.applied?.added).toBe(1);
    expect(result.applied?.failed).toEqual([
      {
        ref: "https://github.com/someone/tool",
        reason: expect.stringMatching(
          /^Added, but fork backup was not turned on\. .*fork of acme\/tool/,
        ),
      },
    ]);
    expect(forkSyncRow("someone/tool")).toBeUndefined();
    // Amber learned it is a fork, so the next run refuses it in the plan.
    const again = await run(id, {
      upsert: [{ url: "https://github.com/someone/tool", forkSync: true }],
    });
    expect(again.plan?.skipped).toEqual([
      {
        ref: "https://github.com/someone/tool",
        reason: "Fork backup not turned on: this repository is a fork of acme/tool.",
      },
    ]);
    expect(infoAsked).toEqual(["someone/tool"]);
  });

  it("reports a forge that cannot answer, and tries again on the next run", async () => {
    const id = await newScript();
    const first = await run(id, {
      upsert: [{ url: "https://github.com/acme/tool", forkSync: true }],
    });
    expect(first.applied?.failed[0]?.reason).toMatch(/could not confirm/);
    expect(forkSyncRow("acme/tool")).toBeUndefined();

    info["acme/tool"] = { status: "not_fork" };
    const second = await run(id, {
      upsert: [{ url: "https://github.com/acme/tool", forkSync: true }],
    });
    expect(second.plan?.update[0]?.changes).toEqual([
      { field: "forkSync.enabled", from: false, to: true },
    ]);
    expect(second.applied).toEqual({ added: 0, updated: 1, removed: 0, failed: [] });
    expect(forkSyncRow("acme/tool")?.enabled).toBe(1);
  });

  it("changes only the fork backup fields that differ, and turns it off", async () => {
    const id = await newScript();
    const repo = seedRepo("acme/tool", id);
    await forkSyncs.update(repo, { enabled: true });

    const tuned = await run(id, {
      upsert: [
        {
          url: "https://github.com/acme/tool",
          forkSync: { enabled: true, intervalMinutes: 60, maxForks: 1000 },
        },
      ],
    });
    expect(tuned.plan?.update[0]?.changes).toEqual([
      { field: "forkSync.intervalMinutes", from: 1440, to: 60 },
    ]);
    expect(forkSyncRow("acme/tool")).toMatchObject({ enabled: 1, interval_minutes: 60 });

    const off = await run(id, {
      upsert: [{ url: "https://github.com/acme/tool", forkSync: false }],
    });
    expect(off.plan?.update[0]?.changes).toEqual([
      { field: "forkSync.enabled", from: true, to: false },
    ]);
    expect(forkSyncRow("acme/tool")?.enabled).toBe(0);

    // Off where it was never on is nothing.
    seedRepo("acme/other", id);
    const nothing = await run(id, {
      upsert: [{ url: "https://github.com/acme/other", forkSync: false }],
    });
    expect(nothing.plan).toMatchObject({ update: [], unchanged: 1 });
    expect(forkSyncRow("acme/other")).toBeUndefined();
  });

  it("refuses a known fork in the plan and still applies the rest of the entry", async () => {
    const id = await newScript();
    seedRepo("someone/tool", id, "acme/tool");
    const result = await run(id, {
      upsert: [{ url: "https://github.com/someone/tool", paused: true, forkSync: true }],
    });
    expect(result.plan?.skipped).toEqual([
      {
        ref: "https://github.com/someone/tool",
        reason: "Fork backup not turned on: this repository is a fork of acme/tool.",
      },
    ]);
    expect(result.plan?.update[0]?.changes).toEqual([{ field: "paused", from: false, to: true }]);
    expect(result.applied).toMatchObject({ updated: 1, failed: [] });
    expect(forkSyncRow("someone/tool")).toBeUndefined();
    expect(infoAsked).toEqual([]);
  });

  it("never touches fork backup on a repository the script did not add", async () => {
    const id = await newScript();
    const other = seedRepo("acme/manual", null);
    await forkSyncs.update(other, { enabled: true });
    const result = await run(id, {
      upsert: [{ url: "https://github.com/acme/manual", forkSync: false }],
    });
    expect(result.plan?.skipped[0]?.reason).toMatch(/not added by this script/);
    expect(forkSyncRow("acme/manual")?.enabled).toBe(1);
  });

  it("says fork backup is GitHub-only where the forge has no fork listing", async () => {
    build({ github: false });
    const id = await newScript();
    const result = await run(id, {
      upsert: [{ url: "https://github.com/acme/tool", forkSync: true }],
    });
    expect(result.plan?.add).toEqual([
      { url: "https://github.com/acme/tool", paused: false, settings: {} },
    ]);
    expect(result.plan?.skipped).toEqual([
      {
        ref: "https://github.com/acme/tool",
        reason: "Fork backup not turned on: it is GitHub-only for now.",
      },
    ]);
    expect(result.applied).toMatchObject({ added: 1, failed: [] });
    expect(forkSyncRow("acme/tool")).toBeUndefined();
  });

  it("plans a dry run without asking the forge or writing anything", async () => {
    const id = await newScript();
    output = { upsert: [{ url: "https://github.com/acme/tool", forkSync: true }] };
    const dry = await scripts.run(id, { trigger: "dry_run" });
    expect(dry.plan?.add[0]?.forkSync).toEqual({ enabled: true });
    expect(infoAsked).toEqual([]);
    expect(db.get("SELECT 1 AS one FROM fork_syncs")).toBeUndefined();
  });

  it("refuses a bad value as a whole, before anything is applied", async () => {
    const id = await newScript();
    const result = await run(id, {
      upsert: [
        "https://github.com/acme/fine",
        { url: "https://github.com/acme/tool", forkSync: { maxForks: 0 } },
      ],
    });
    expect(result.outcome).toBe("error");
    expect(result.error).toMatch(/forkSync/);
    expect(db.get("SELECT 1 AS one FROM repos")).toBeUndefined();
  });

  it("reports failure when fork backup is not wired in", async () => {
    build({ withForkSyncs: false });
    const id = await newScript();
    info["acme/tool"] = { status: "not_fork" };
    const result = await run(id, {
      upsert: [{ url: "https://github.com/acme/tool", forkSync: true }],
    });
    expect(result.applied?.failed[0]?.reason).toMatch(/not available/);
  });
});
