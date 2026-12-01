import type { AmberEvent, CreateScript } from "@amber/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/db.ts";
import { getScopeSettings } from "../src/domain/settings.ts";
import { EventBus } from "../src/events.ts";
import { createConsoleLogger } from "../src/logging.ts";
import type { SandboxInput, SandboxResult } from "../src/scripts/sandbox.ts";
import {
  createScriptService,
  FAILED_SCRIPT_RETRY_MINUTES,
  generateScriptUid,
  SCRIPT_RUNS_KEPT,
  type ScriptService,
} from "../src/scripts/service.ts";
import { startScriptTimer } from "../src/scripts/timer.ts";
import { createTempDb, seedForge, type TempDb } from "./helpers.ts";

/**
 * The service against a real database, with the sandbox replaced by a
 * function the test scripts: what matters here is what Amber does with an
 * output, not how the code that produced it ran (scriptSandbox.test.ts).
 */

const CODE = "export default () => {};";
const MINUTE = 60_000;

let temp: TempDb;
let db: Db;
let scripts: ScriptService;
let clock: number;
let events: AmberEvent[];
let removed: string[];
/** What the next sandbox call answers. */
let answer: (input: SandboxInput) => Partial<SandboxResult> | Promise<Partial<SandboxResult>>;
let calls: SandboxInput[];

const returns = (result: unknown) => () => ({ ok: true, result });

function draft(overrides: Partial<CreateScript> = {}): CreateScript {
  return {
    name: "Wanted",
    code: CODE,
    intervalMinutes: 60,
    enabled: false,
    removeEnabled: false,
    ...overrides,
  };
}

function repoRow(path: string) {
  return db.get<{ id: number; script_id: number | null; state: string }>(
    "SELECT repos.id, script_id, state FROM repos WHERE path = ?",
    path,
  );
}

/** A repository that exists already, added by something other than a script. */
function seedRepo(path: string, scriptId: number | null = null): number {
  const forgeId = seedForge(db);
  const short = generateScriptUid().slice(0, 8);
  return db.run(
    `INSERT INTO repos (forge_id, path, display_name, slug, short_id, script_id, disk_usage_bytes,
       owner_user_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 2048, (SELECT id FROM users WHERE is_admin = 1), 1, 1)`,
    forgeId,
    path,
    path.split("/").pop() ?? path,
    `${path.replace("/", "-")}-${short}`,
    short,
    scriptId,
  ).lastInsertRowid;
}

beforeEach(() => {
  temp = createTempDb();
  db = temp.db;
  clock = 1_000_000;
  events = [];
  removed = [];
  calls = [];
  answer = returns(null);
  const bus = new EventBus();
  bus.subscribe((event) => events.push(event));
  scripts = createScriptService({
    db,
    log: createConsoleLogger("silent"),
    events: bus,
    now: () => clock,
    removeFiles: async (repo) => {
      removed.push(repo.path);
    },
    sandbox: async (input) => {
      calls.push(input);
      return {
        ok: true,
        result: null,
        error: null,
        logs: "",
        logsTruncated: false,
        durationMs: 1,
        ...(await answer(input)),
      };
    },
  });
});

afterEach(() => {
  temp.close();
});

describe("saving a script", () => {
  it("assigns a unique id, dry-runs it, and applies nothing", async () => {
    answer = returns({ upsert: ["https://github.com/nodejs/node"] });
    const { script, check } = await scripts.create(draft());
    expect(script.uid).toMatch(/^[a-z0-9]{12}$/);
    expect(script).toMatchObject({ enabled: false, removeEnabled: false, nextRunAt: null });
    expect(check.diagnostics).toEqual([]);
    expect(check.run).toMatchObject({ trigger: "dry_run", dryRun: true, outcome: "success" });
    expect(check.run?.plan?.add).toEqual([
      { url: "https://github.com/nodejs/node", paused: false, settings: {} },
    ]);
    expect(check.run?.applied).toBeNull();
    expect(repoRow("nodejs/node")).toBeUndefined();
    // The dry run is in the history; the script learned it was one.
    expect(scripts.runs(script.id)).toHaveLength(1);
    expect(calls[0]?.context).toMatchObject({
      dryRun: true,
      script: { id: script.uid, name: "Wanted", intervalMinutes: 60, removeEnabled: false },
    });
    expect(calls[0]?.mine).toEqual([]);
  });

  it("gives every script a different id", async () => {
    const a = await scripts.create(draft({ name: "a" }));
    const b = await scripts.create(draft({ name: "b" }));
    expect(a.script.uid).not.toBe(b.script.uid);
    expect(scripts.list().map((script) => script.name)).toEqual(["a", "b"]);
  });

  it("refuses code that does not type check, with the diagnostics, and saves nothing", async () => {
    await expect(scripts.create(draft({ code: "export const x = 1;" }))).rejects.toMatchObject({
      code: "invalid",
      details: { diagnostics: [{ line: 1, column: 1 }] },
    });
    expect(scripts.list()).toEqual([]);
    expect(calls).toEqual([]);

    const { script } = await scripts.create(draft());
    await expect(
      scripts.update(script.id, { code: "export default ( => {" }),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(scripts.get(script.id).code).toBe(CODE);
  });

  it("dry-runs again only when the code or the remove switch changed", async () => {
    const { script } = await scripts.create(draft());
    expect(
      (await scripts.update(script.id, { name: "Renamed", intervalMinutes: 5 })).check,
    ).toBeNull();
    expect((await scripts.update(script.id, { removeEnabled: true })).check?.run?.dryRun).toBe(
      true,
    );
    const edited = await scripts.update(script.id, { code: `${CODE}\n` });
    expect(edited.check?.run?.dryRun).toBe(true);
    expect(edited.script).toMatchObject({
      name: "Renamed",
      removeEnabled: true,
      intervalMinutes: 5,
    });
  });

  it("checks unsaved code without saving or recording anything", async () => {
    answer = returns({ upsert: ["https://github.com/a/b"], remove: ["https://github.com/a/c"] });
    const check = await scripts.check({ code: CODE });
    expect(check.run).toMatchObject({ id: null, dryRun: true });
    expect(check.run?.plan).toMatchObject({ removeIgnored: 1 });
    expect(check.run?.plan?.add).toHaveLength(1);
    expect(scripts.list()).toEqual([]);
    expect(repoRow("a/b")).toBeUndefined();
    expect((await scripts.check({ code: "export default 1;" })).run).toBeNull();
  });

  it("checks new code as an existing script without recording it", async () => {
    const { script } = await scripts.create(draft());
    seedRepo("a/mine", script.id);
    answer = returns({ remove: ["https://github.com/a/mine"] });
    const check = await scripts.check({
      code: `${CODE} `,
      scriptId: script.id,
      removeEnabled: true,
    });
    expect(check.run?.plan?.remove).toHaveLength(1);
    expect(check.run?.id).toBeNull();
    expect(scripts.runs(script.id)).toHaveLength(1);
    expect(repoRow("a/mine")).toBeDefined();
    expect(scripts.get(script.id).code).toBe(CODE);
  });
});

describe("a real run", () => {
  it("adds what Amber does not have, as the script's own, through the import path", async () => {
    const { script } = await scripts.create(draft());
    answer = returns({
      upsert: [
        "github.com/nodejs/node",
        { url: "https://github.com/a/paused", paused: true, settings: { paranoid: true } },
      ],
    });
    const run = await scripts.run(script.id, { trigger: "manual" });
    expect(run).toMatchObject({ trigger: "manual", dryRun: false, outcome: "success" });
    expect(run.applied).toEqual({ added: 2, updated: 0, removed: 0, failed: [] });
    expect(repoRow("nodejs/node")).toMatchObject({ script_id: script.id, state: "active" });
    const paused = repoRow("a/paused");
    expect(paused).toMatchObject({ script_id: script.id, state: "paused" });
    expect(getScopeSettings(db, "repo", paused!.id)).toEqual({ paranoid: true });
    expect(events.filter((event) => event.type === "repo.created")).toHaveLength(2);
    expect(scripts.get(script.id)).toMatchObject({
      repoCount: 2,
      lastRunAt: clock,
      lastError: null,
    });

    // The next run sees them as its own.
    answer = returns(null);
    await scripts.run(script.id, { trigger: "manual" });
    const mine = calls.at(-1)?.mine as { url: string; overrides: unknown }[];
    expect(mine.map((repo) => repo.url).sort()).toEqual([
      "https://github.com/a/paused",
      "https://github.com/nodejs/node",
    ]);
  });

  it("never touches a repository something else added", async () => {
    const other = seedRepo("a/manual");
    const { script } = await scripts.create(draft({ removeEnabled: true }));
    answer = returns({
      upsert: [{ url: "https://github.com/a/manual", paused: true, settings: { paranoid: true } }],
      remove: [other],
    });
    const run = await scripts.run(script.id, { trigger: "manual" });
    expect(run.applied).toEqual({ added: 0, updated: 0, removed: 0, failed: [] });
    expect(run.plan?.skipped.map((entry) => entry.reason)).toEqual([
      expect.stringMatching(/not added by this script/),
      expect.stringMatching(/cannot remove it/),
    ]);
    expect(repoRow("a/manual")).toMatchObject({ script_id: null, state: "active" });
    expect(getScopeSettings(db, "repo", other)).toEqual({});
    expect(removed).toEqual([]);
  });

  it("never touches another script's repository either", async () => {
    const first = await scripts.create(draft({ name: "first" }));
    const second = await scripts.create(draft({ name: "second", removeEnabled: true }));
    seedRepo("a/firsts", first.script.id);
    answer = returns({
      upsert: [{ url: "https://github.com/a/firsts", paused: true }],
      remove: ["https://github.com/a/firsts"],
    });
    const run = await scripts.run(second.script.id, { trigger: "manual" });
    expect(run.plan).toMatchObject({ add: [], update: [], remove: [] });
    expect(repoRow("a/firsts")).toMatchObject({ script_id: first.script.id, state: "active" });
  });

  it("updates only the named fields that differ on its own repositories", async () => {
    const { script } = await scripts.create(draft());
    const id = seedRepo("a/mine", script.id);
    answer = returns({
      upsert: [
        { url: "https://github.com/a/mine", paused: true, settings: { clone_mode: "mirror" } },
      ],
    });
    const first = await scripts.run(script.id, { trigger: "manual" });
    expect(first.plan?.update).toEqual([
      {
        repoId: id,
        url: "https://github.com/a/mine",
        changes: [
          { field: "paused", from: false, to: true },
          { field: "clone_mode", from: null, to: "mirror" },
        ],
      },
    ]);
    expect(first.applied).toMatchObject({ updated: 1 });
    expect(repoRow("a/mine")?.state).toBe("paused");
    expect(getScopeSettings(db, "repo", id)).toEqual({ clone_mode: "mirror" });
    expect(events.some((event) => event.type === "repo.updated")).toBe(true);

    // The same output again changes nothing.
    const second = await scripts.run(script.id, { trigger: "manual" });
    expect(second.plan).toMatchObject({ update: [], unchanged: 1 });

    // null clears; an omitted key and an omitted `paused` are left alone.
    answer = returns({
      upsert: [{ url: "https://github.com/a/mine", settings: { clone_mode: null } }],
    });
    const third = await scripts.run(script.id, { trigger: "manual" });
    expect(third.plan?.update[0]?.changes).toEqual([
      { field: "clone_mode", from: "mirror", to: null },
    ]);
    expect(getScopeSettings(db, "repo", id)).toEqual({});
    expect(repoRow("a/mine")?.state).toBe("paused");
  });

  it("skips entries it cannot use and still applies the rest", async () => {
    const { script } = await scripts.create(draft());
    answer = returns({
      upsert: [
        "not a url at all",
        "git@github.com:a/ssh.git",
        "https://github.com/nodejs",
        "https://github.com/a/good",
        "https://github.com/a/good.git",
        "# comment",
      ],
    });
    const run = await scripts.run(script.id, { trigger: "manual" });
    expect(run.applied).toMatchObject({ added: 1 });
    expect(run.plan?.add.map((entry) => entry.url)).toEqual(["https://github.com/a/good"]);
    expect(run.plan?.skipped).toHaveLength(5);
    expect(run.plan?.skipped[2]?.reason).toMatch(/whole user or organization/);
    expect(run.plan?.skipped[3]?.reason).toMatch(/more than once/);
    // No namespace sync was created on the side.
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM account_syncs")?.n).toBe(0);
  });

  it("never echoes a credential a script put in a URL, anywhere in the run", async () => {
    const { script } = await scripts.create(draft({ removeEnabled: true }));
    answer = returns({
      upsert: [
        "https://someone:hunter2SECRET@github.com/a/with-password",
        "https://ghp_SECRETtoken@github.com/",
        "ssh://git:SECRETssh@github.com/a/b",
      ],
      remove: ["https://x:SECRETremove@github.com/a/nothing", "ghp_SECRETbare@github.com"],
    });
    const run = await scripts.run(script.id, { trigger: "manual" });
    expect(run.plan?.skipped.length).toBeGreaterThanOrEqual(4);
    const everything = JSON.stringify([run, scripts.runs(script.id), scripts.get(script.id)]);
    expect(everything).not.toContain("SECRET");
    expect(everything).toContain("***@github.com");
    expect(
      JSON.stringify(temp.db.all("SELECT plan, applied, error FROM script_runs")),
    ).not.toContain("SECRET");
  });

  it("reports an import the importer refuses and keeps going", async () => {
    const { script } = await scripts.create(draft());
    // A host Amber has never seen: the egress rule refuses it without DNS.
    answer = returns({ upsert: ["http://10.0.0.5/a/lan", "https://github.com/a/ok"] });
    const run = await scripts.run(script.id, { trigger: "manual" });
    expect(run.applied?.added).toBe(1);
    expect(run.applied?.failed).toEqual([
      { ref: "http://10.0.0.5/a/lan", reason: expect.any(String) },
    ]);
    expect(repoRow("a/lan")).toBeUndefined();
    // Still a successful run, but the list says something was refused.
    expect(run.outcome).toBe("success");
    expect(scripts.get(script.id).lastError).toMatch(/^1 of this run's changes/);
  });
});

describe("removing", () => {
  it("ignores the remove list entirely while the switch is off", async () => {
    const { script } = await scripts.create(draft());
    seedRepo("a/mine", script.id);
    answer = returns({
      remove: ["https://github.com/a/mine", "https://github.com/a/nothing", 999],
    });
    const run = await scripts.run(script.id, { trigger: "manual" });
    expect(run.plan).toMatchObject({ remove: [], removeIgnored: 3, skipped: [] });
    expect(run.applied).toMatchObject({ removed: 0 });
    expect(repoRow("a/mine")).toBeDefined();
    expect(removed).toEqual([]);
  });

  it("deletes its own repositories and their files once the switch is on", async () => {
    const { script } = await scripts.create(draft({ removeEnabled: true }));
    const byUrl = seedRepo("a/by-url", script.id);
    const byId = seedRepo("a/by-id", script.id);
    answer = returns({
      remove: ["https://github.com/a/by-url", byId, byId, "https://github.com/a/gone"],
    });
    const dry = await scripts.run(script.id, { trigger: "dry_run" });
    expect(dry.plan?.remove).toEqual([
      { repoId: byUrl, url: "https://github.com/a/by-url", diskUsageBytes: 2048 },
      { repoId: byId, url: "https://github.com/a/by-id", diskUsageBytes: 2048 },
    ]);
    expect(dry.plan?.skipped).toEqual([
      { ref: "https://github.com/a/gone", reason: expect.stringMatching(/nothing to remove/) },
    ]);
    expect(repoRow("a/by-url")).toBeDefined();
    expect(removed).toEqual([]);

    const run = await scripts.run(script.id, { trigger: "manual" });
    expect(run.applied).toMatchObject({ removed: 2, failed: [] });
    expect(repoRow("a/by-url")).toBeUndefined();
    expect(repoRow("a/by-id")).toBeUndefined();
    expect(removed.sort()).toEqual(["a/by-id", "a/by-url"]);
    expect(events.filter((event) => event.type === "repo.deleted")).toHaveLength(2);
  });

  it("keeps a repository listed in both upsert and remove", async () => {
    const { script } = await scripts.create(draft({ removeEnabled: true }));
    seedRepo("a/both", script.id);
    answer = returns({
      upsert: ["https://github.com/a/both"],
      remove: ["https://github.com/a/both"],
    });
    const run = await scripts.run(script.id, { trigger: "manual" });
    expect(run.plan?.remove).toEqual([]);
    expect(run.plan?.skipped[0]?.reason).toMatch(/both upsert and remove/);
    expect(repoRow("a/both")).toBeDefined();
  });

  it("re-reads the switch when it applies, not only when it plans", async () => {
    const { script } = await scripts.create(draft({ removeEnabled: true }));
    seedRepo("a/mine", script.id);
    answer = () => {
      // The admin turns removal off while the script is still running.
      db.run("UPDATE scripts SET remove_enabled = 0 WHERE id = ?", script.id);
      return { ok: true, result: { remove: ["https://github.com/a/mine"] } };
    };
    const run = await scripts.run(script.id, { trigger: "manual" });
    expect(run.applied).toEqual({
      added: 0,
      updated: 0,
      removed: 0,
      failed: [{ ref: "https://github.com/a/mine", reason: expect.stringMatching(/off/) }],
    });
    expect(repoRow("a/mine")).toBeDefined();
    expect(removed).toEqual([]);
  });

  it("reports a failed file removal without losing the rest of the run", async () => {
    const bus = new EventBus();
    const failing = createScriptService({
      db,
      log: createConsoleLogger("silent"),
      events: bus,
      removeFiles: async () => {
        throw new Error("EBUSY");
      },
      sandbox: async () => ({
        ok: true,
        result: { remove: ["https://github.com/a/mine"], upsert: ["https://github.com/a/new"] },
        error: null,
        logs: "",
        logsTruncated: false,
        durationMs: 1,
      }),
    });
    const { script } = await failing.create(draft({ removeEnabled: true }));
    seedRepo("a/mine", script.id);
    const run = await failing.run(script.id, { trigger: "manual" });
    expect(run.applied).toMatchObject({ added: 1, removed: 0 });
    expect(run.applied?.failed).toEqual([
      { ref: "https://github.com/a/mine", reason: "Could not remove this repository." },
    ]);
  });

  it("keeps a deleted script's repositories as ordinary ones", async () => {
    const { script } = await scripts.create(draft());
    seedRepo("a/mine", script.id);
    scripts.remove(script.id);
    expect(repoRow("a/mine")).toMatchObject({ script_id: null });
    expect(scripts.list()).toEqual([]);
    expect(() => scripts.get(script.id)).toThrow(/does not exist/);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM script_runs")?.n).toBe(0);
  });
});

describe("a run that fails applies nothing", () => {
  it.each([
    ["a throw", () => ({ ok: false, error: "Error: boom" }), /boom/],
    ["an unknown key", returns({ upserts: ["https://github.com/a/b"] }), /does not understand/],
    ["a wrong type", returns({ upsert: "https://github.com/a/b" }), /does not understand/],
    ["not an object", returns(7), /does not understand/],
    [
      "a bad setting value",
      returns({
        upsert: [
          "https://github.com/a/first",
          { url: "https://github.com/a/b", settings: { clone_mode: "nope" } },
        ],
      }),
      /upsert\.1\.settings/,
    ],
    [
      "a setting that is not a repository's",
      returns({
        upsert: [{ url: "https://github.com/a/b", settings: { max_concurrent_syncs: 1 } }],
      }),
      /max_concurrent_syncs/,
    ],
  ])("%s", async (_name, sandboxAnswer, message) => {
    const { script } = await scripts.create(draft({ removeEnabled: true }));
    seedRepo("a/mine", script.id);
    answer = sandboxAnswer as typeof answer;
    const run = await scripts.run(script.id, { trigger: "manual" });
    expect(run).toMatchObject({ outcome: "error", applied: null, plan: null });
    expect(run.error).toMatch(message);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM repos")?.n).toBe(1);
    expect(scripts.get(script.id).lastError).toMatch(message);
  });

  it("keeps the script's console output on a failed run", async () => {
    const { script } = await scripts.create(draft());
    answer = () => ({ ok: false, error: "Error: x", logs: "fetching...\n", logsTruncated: true });
    const run = await scripts.run(script.id, { trigger: "manual" });
    expect(run).toMatchObject({ logs: "fetching...\n", logsTruncated: true });
    expect(scripts.runs(script.id)[0]).toMatchObject({
      logs: "fetching...\n",
      logsTruncated: true,
    });
  });
});

describe("the schedule", () => {
  it("runs an enabled script when it is due, and not before", async () => {
    answer = returns({ upsert: ["https://github.com/a/b"] });
    const { script } = await scripts.create(draft({ enabled: true, intervalMinutes: 30 }));
    expect(script.nextRunAt).toBe(clock);
    expect(repoRow("a/b")).toBeUndefined();

    const ran = await scripts.runDue();
    expect(ran).toHaveLength(1);
    expect(ran[0]).toMatchObject({ trigger: "schedule", dryRun: false });
    expect(repoRow("a/b")).toBeDefined();
    expect(scripts.get(script.id).nextRunAt).toBe(clock + 30 * MINUTE);

    clock += 29 * MINUTE;
    expect(await scripts.runDue()).toEqual([]);
    clock += MINUTE;
    expect(await scripts.runDue()).toHaveLength(1);
  });

  it("never runs a disabled script on its own", async () => {
    const { script } = await scripts.create(draft({ enabled: false }));
    clock += 1000 * MINUTE;
    expect(await scripts.runDue()).toEqual([]);
    // "Run now" still works and does not put it on a schedule.
    await scripts.run(script.id, { trigger: "manual" });
    expect(scripts.get(script.id).nextRunAt).toBeNull();
  });

  it("retries a failed run sooner than a long interval", async () => {
    const { script } = await scripts.create(draft({ enabled: true, intervalMinutes: 1440 }));
    answer = () => ({ ok: false, error: "Error: offline" });
    await scripts.runDue();
    expect(scripts.get(script.id)).toMatchObject({
      nextRunAt: clock + FAILED_SCRIPT_RETRY_MINUTES * MINUTE,
      lastError: "Error: offline",
    });
    answer = returns(null);
    clock += FAILED_SCRIPT_RETRY_MINUTES * MINUTE;
    await scripts.runDue();
    expect(scripts.get(script.id)).toMatchObject({
      nextRunAt: clock + 1440 * MINUTE,
      lastError: null,
    });
  });

  it("reschedules when it is enabled, disabled or its interval changes", async () => {
    const { script } = await scripts.create(draft({ enabled: false, intervalMinutes: 60 }));
    expect((await scripts.update(script.id, { enabled: true })).script.nextRunAt).toBe(clock);
    await scripts.runDue();
    clock += 10 * MINUTE;
    expect((await scripts.update(script.id, { intervalMinutes: 5 })).script.nextRunAt).toBe(clock);
    expect((await scripts.update(script.id, { intervalMinutes: 120 })).script.nextRunAt).toBe(
      clock - 10 * MINUTE + 120 * MINUTE,
    );
    expect((await scripts.update(script.id, { enabled: false })).script.nextRunAt).toBeNull();
  });

  it("refuses a second run of a script that is still running", async () => {
    const { script } = await scripts.create(draft({ enabled: true }));
    let release = (): void => undefined;
    answer = () =>
      new Promise((resolve) => {
        release = () => {
          resolve({ ok: true, result: null });
        };
      });
    const first = scripts.run(script.id, { trigger: "manual" });
    await expect(scripts.run(script.id, { trigger: "manual" })).rejects.toMatchObject({
      code: "conflict",
    });
    // The timer skips it instead of failing.
    expect(await scripts.runDue()).toEqual([]);
    // A save while it runs still gets its dry run: that one writes nothing.
    const releaseReal = release;
    answer = returns(null);
    expect((await scripts.update(script.id, { removeEnabled: true })).check?.run?.dryRun).toBe(
      true,
    );
    release = releaseReal;
    release();
    expect((await first).outcome).toBe("success");
  });

  it("survives a script deleted while it runs", async () => {
    const { script } = await scripts.create(draft());
    seedRepo("a/mine", script.id);
    answer = () => {
      scripts.remove(script.id);
      return { ok: true, result: { upsert: [{ url: "https://github.com/a/mine", paused: true }] } };
    };
    const run = await scripts.run(script.id, { trigger: "manual" });
    expect(run.id).toBeNull();
    expect(run.applied).toMatchObject({ updated: 0 });
    expect(repoRow("a/mine")).toMatchObject({ script_id: null, state: "active" });
  });

  it("keeps a bounded history, newest first", async () => {
    const { script } = await scripts.create(draft());
    for (let i = 0; i < SCRIPT_RUNS_KEPT + 5; i += 1) {
      clock += 1;
      await scripts.run(script.id, { trigger: "dry_run" });
    }
    const runs = scripts.runs(script.id);
    expect(runs).toHaveLength(SCRIPT_RUNS_KEPT);
    expect(runs[0]!.startedAt).toBeGreaterThan(runs.at(-1)!.startedAt);
    // A row whose stored detail no longer parses still lists.
    db.run("UPDATE script_runs SET plan = 'not json' WHERE id = ?", runs[0]!.id);
    expect(scripts.runs(script.id)[0]).toMatchObject({ id: runs[0]!.id, plan: null });
  });
});

describe("the script timer", () => {
  it("runs what is due on a tick, one pass at a time, and survives a failing pass", async () => {
    let release = (): void => undefined;
    const runDue = vi
      .fn<() => Promise<never[]>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => {
              resolve([]);
            };
          }),
      )
      .mockRejectedValueOnce(new Error("db is closed"))
      .mockResolvedValue([]);
    const timer = startScriptTimer({
      scripts: { runDue },
      log: createConsoleLogger("silent"),
      intervalMs: 3_600_000,
    });
    const first = timer.tick();
    await timer.tick();
    expect(runDue).toHaveBeenCalledTimes(1);
    release();
    await first;
    await timer.tick();
    await timer.tick();
    expect(runDue).toHaveBeenCalledTimes(3);
    timer.stop();
  });
});
