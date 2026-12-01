import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db/db.ts";
import { migrate } from "../src/db/migrate.ts";
import { migrations } from "../src/db/migrations.ts";
import { createConsoleLogger } from "../src/logging.ts";

const log = createConsoleLogger("silent");
const TABLES = ["forges", "users", "repos", "sync_runs", "scripts"] as const;

let dir: string;
let db: Db;
let forgeId: number;
let rootId: number;

function addRepo(path: string, slug: string, shortId: string): number {
  return db.run(
    `INSERT INTO repos (forge_id, path, display_name, slug, short_id, owner_user_id,
       created_at, updated_at)
     VALUES (?, ?, 'x', ?, ?, (SELECT id FROM users WHERE is_admin = 1), 1, 2)`,
    forgeId,
    path,
    slug,
    shortId,
  ).lastInsertRowid;
}

/** A populated instance at schema 012. */
function seedAt012(): void {
  migrate(
    db,
    log,
    migrations.filter((migration) => migration.name < "013"),
  );
  forgeId = db.run(
    "INSERT INTO forges (protocol, host, port, kind, created_at, updated_at) VALUES ('https', 'forge.example.com', NULL, 'github', 1, 1)",
  ).lastInsertRowid;
  rootId = addRepo("a/root", "a-root", "idroot01");
  db.run(
    `INSERT INTO sync_runs (repo_id, started_at, finished_at, outcome, duration_ms, created_at, updated_at)
     VALUES (?, 100, 110, 'success', 10, 1, 1)`,
    rootId,
  );
  db.run(
    "INSERT INTO scripts (uid, name, code, created_at, updated_at) VALUES ('u1', 'n', 'c', 1, 1)",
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

function addForkSync(repoId: number): number {
  return db.run("INSERT INTO fork_syncs (repo_id, created_at, updated_at) VALUES (?, 1, 1)", repoId)
    .lastInsertRowid;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "amber-mig13-"));
  db = openDb(join(dir, "state", "amber.db"));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("013_fork_syncs", () => {
  it("loses nothing, and no existing repository belongs to a fork backup", () => {
    seedAt012();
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
    expect(db.all("SELECT fork_sync_id FROM repos")).toEqual([{ fork_sync_id: null }]);
    expect(db.all("SELECT * FROM fork_syncs")).toEqual([]);
  });

  it("creates a fork backup off, daily, capped at 1000, and one per repository", () => {
    seedAt012();
    migrate(db, log);
    const id = addForkSync(rootId);
    expect(
      db.get(
        "SELECT enabled, interval_minutes, max_forks, next_run_at, truncated FROM fork_syncs WHERE id = ?",
        id,
      ),
    ).toEqual({
      enabled: 0,
      interval_minutes: 1440,
      max_forks: 1000,
      next_run_at: null,
      truncated: 0,
    });
    expect(() => addForkSync(rootId)).toThrow();
    expect(() => db.run("UPDATE fork_syncs SET max_forks = 0 WHERE id = ?", id)).toThrow();
    expect(() => db.run("UPDATE fork_syncs SET interval_minutes = 0 WHERE id = ?", id)).toThrow();
    expect(() => db.run("UPDATE fork_syncs SET enabled = 2 WHERE id = ?", id)).toThrow();
    expect(() => addForkSync(999)).toThrow();
  });

  it("goes with its root, and leaves the forks it added behind as ordinary repositories", () => {
    seedAt012();
    migrate(db, log);
    const syncId = addForkSync(rootId);
    const forkId = addRepo("b/root", "b-root", "idfork01");
    db.run("UPDATE repos SET fork_sync_id = ? WHERE id = ?", syncId, forkId);
    expect(() => db.run("UPDATE repos SET fork_sync_id = 999 WHERE id = ?", forkId)).toThrow();

    db.run("DELETE FROM repos WHERE id = ?", rootId);

    expect(db.all("SELECT * FROM fork_syncs")).toEqual([]);
    expect(db.all("SELECT id, fork_sync_id FROM repos")).toEqual([
      { id: forkId, fork_sync_id: null },
    ]);
  });
});
