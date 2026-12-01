import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db/db.ts";
import { migrate } from "../src/db/migrate.ts";
import { migrations } from "../src/db/migrations.ts";
import { createConsoleLogger } from "../src/logging.ts";

const log = createConsoleLogger("silent");
const TABLES = ["forges", "users", "repos", "sync_runs"] as const;

let dir: string;
let db: Db;
let repoId: number;

/** A populated instance at schema 011. */
function seedAt011(): void {
  migrate(
    db,
    log,
    migrations.filter((migration) => migration.name < "012"),
  );
  const forgeId = db.run(
    "INSERT INTO forges (protocol, host, port, kind, created_at, updated_at) VALUES ('https', 'forge.example.com', NULL, 'github', 1, 1)",
  ).lastInsertRowid;
  repoId = db.run(
    `INSERT INTO repos (forge_id, path, display_name, slug, short_id, stars, owner_user_id,
       created_at, updated_at)
     VALUES (?, 'a/live', 'live', 'a-live', 'idlive01', 5, (SELECT id FROM users WHERE is_admin = 1), 1, 2)`,
    forgeId,
  ).lastInsertRowid;
  db.run(
    `INSERT INTO sync_runs (repo_id, started_at, finished_at, outcome, duration_ms, created_at, updated_at)
     VALUES (?, 100, 110, 'success', 10, 1, 1)`,
    repoId,
  );
}

function snapshot(): Record<string, Record<string, unknown>[]> {
  return Object.fromEntries(
    TABLES.map((table) => [
      table,
      db.all<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY id`),
    ]),
  );
}

function addScript(uid: string): number {
  return db.run(
    "INSERT INTO scripts (uid, name, code, created_at, updated_at) VALUES (?, 'n', 'c', 1, 1)",
    uid,
  ).lastInsertRowid;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "amber-mig12-"));
  db = openDb(join(dir, "state", "amber.db"));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("012_custom_scripts", () => {
  it("loses nothing, and no existing repository belongs to a script", () => {
    seedAt011();
    const before = snapshot();
    migrate(db, log);
    const after = snapshot();
    for (const table of TABLES) {
      expect(after[table], table).toHaveLength(before[table]!.length);
      after[table]!.forEach((row, index) => {
        const old = before[table]![index]!;
        expect(Object.fromEntries(Object.keys(old).map((key) => [key, row[key]])), table).toEqual(
          old,
        );
      });
    }
    expect(db.all("SELECT script_id, origin FROM repos")).toEqual([
      { script_id: null, origin: "manual" },
    ]);
    expect(db.all("SELECT * FROM scripts")).toEqual([]);
  });

  it("creates scripts off the schedule and unable to remove, by default", () => {
    seedAt011();
    migrate(db, log);
    const id = addScript("uid-a");
    expect(
      db.get(
        "SELECT enabled, remove_enabled, interval_minutes, next_run_at FROM scripts WHERE id = ?",
        id,
      ),
    ).toEqual({ enabled: 0, remove_enabled: 0, interval_minutes: 1440, next_run_at: null });
    expect(() => addScript("uid-a")).toThrow();
    expect(() => db.run("UPDATE scripts SET interval_minutes = 0 WHERE id = ?", id)).toThrow();
    expect(() => db.run("UPDATE scripts SET remove_enabled = 2 WHERE id = ?", id)).toThrow();
  });

  it("detaches, never deletes, a repository when its script is deleted", () => {
    seedAt011();
    migrate(db, log);
    const id = addScript("uid-a");
    db.run("UPDATE repos SET script_id = ? WHERE id = ?", id, repoId);
    db.run(
      `INSERT INTO script_runs (script_id, trigger, started_at, finished_at, outcome, created_at, updated_at)
       VALUES (?, 'manual', 1, 2, 'success', 1, 1)`,
      id,
    );
    db.run("DELETE FROM scripts WHERE id = ?", id);
    expect(db.all("SELECT id, script_id FROM repos")).toEqual([{ id: repoId, script_id: null }]);
    expect(db.all("SELECT * FROM script_runs")).toEqual([]);
    expect(db.all("SELECT id FROM sync_runs")).toHaveLength(1);
  });

  it("refuses a repository that names a script that does not exist", () => {
    seedAt011();
    migrate(db, log);
    expect(() => db.run("UPDATE repos SET script_id = 999 WHERE id = ?", repoId)).toThrow();
    expect(() =>
      db.run(
        `INSERT INTO script_runs (script_id, trigger, started_at, finished_at, outcome, created_at, updated_at)
         VALUES (999, 'manual', 1, 2, 'success', 1, 1)`,
      ),
    ).toThrow();
  });

  it("does not hand a deleted script's row id to the next one", () => {
    seedAt011();
    migrate(db, log);
    const first = addScript("uid-a");
    db.run("DELETE FROM scripts WHERE id = ?", first);
    expect(addScript("uid-b")).toBeGreaterThan(first);
  });
});
