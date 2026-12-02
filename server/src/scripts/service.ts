import { randomBytes } from "node:crypto";
import {
  scriptPlanSchema,
  type ScriptForkSync,
  scriptRunSchema,
  type CreateScript,
  type Script,
  type ScriptCheck,
  type ScriptPlan,
  type ScriptRun,
  type ScriptRunTrigger,
  type UpdateScript,
} from "@amber/shared";
import type { Logger } from "pino";
import type { Db } from "../db/db.ts";
import { refreshCapState } from "../domain/caps.ts";
import { conflict, DomainError, invalid, notFound } from "../domain/errors.ts";
import { commitImport } from "../domain/importer.ts";
import { deleteRepo, updateRepo, type RepoFileRemover } from "../domain/repos.ts";
import { putScopeSettings } from "../domain/settings.ts";
import { getAdminUser, type User } from "../domain/users.ts";
import type { EventBus } from "../events.ts";
import type { ForkSyncService } from "../forkSync/service.ts";
import { repoAudience } from "../security/audience.ts";
import { buildScriptInputs, type ScriptIdentity } from "./inputs.ts";
import { planScript, ScriptOutputError, type ScriptPlanDetail } from "./plan.ts";
import type { ScriptSandbox } from "./sandbox.ts";
import { typecheckScript } from "./typecheck.ts";

/**
 * Custom scripts: storage, the check on save, and runs. The routes and the
 * timer are thin callers of this. See "Custom scripts" in
 * docs/ARCHITECTURE.md.
 *
 * A run is: build the two arguments, run the code in the sandbox, plan the
 * output (scripts/plan.ts), and, unless it is a dry run, apply the plan. A
 * script that throws, times out or returns something invalid applies NOTHING.
 * Everything a script adds belongs to the admin and is created through the
 * same import path as the Import page, so host vetting, the egress rule and
 * "already backed up" behave exactly as they do there.
 */

/** A failed scheduled run is retried after at most this long, like an account sync. */
export const FAILED_SCRIPT_RETRY_MINUTES = 60;
/** Runs kept per script. Dry runs count: they are what the page shows after a save. */
export const SCRIPT_RUNS_KEPT = 50;
const MINUTE_MS = 60_000;
const UID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const UID_LENGTH = 12;

export interface ScriptServiceDeps {
  db: Db;
  log: Logger;
  events: Pick<EventBus, "publish">;
  sandbox: ScriptSandbox;
  /** Deletes a repo's backup directory. A removal always removes the files. */
  removeFiles: RepoFileRemover;
  now?: () => number;
  /** Test seam. The TypeScript checker by default. */
  typecheck?: typeof typecheckScript;
  /**
   * Fork backup, for an upsert's `forkSync`. Through the service, so a script
   * gets the same not-a-fork check as the admin's switch. Without it an entry
   * that asks is reported as failed.
   */
  forkSyncs?: Pick<ForkSyncService, "update" | "supports">;
}

interface ScriptRow {
  id: number;
  uid: string;
  name: string;
  code: string;
  enabled: number;
  remove_enabled: number;
  interval_minutes: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  repo_count: number;
}

interface RunRow {
  id: number;
  trigger: string;
  started_at: number;
  finished_at: number;
  outcome: string;
  error: string | null;
  logs: string;
  logs_truncated: number;
  plan: string | null;
  applied: string | null;
}

const SCRIPT_SQL = `SELECT scripts.*,
    (SELECT COUNT(*) FROM repos WHERE repos.script_id = scripts.id) AS repo_count
  FROM scripts`;

function toScript(row: ScriptRow): Script {
  return {
    id: row.id,
    uid: row.uid,
    name: row.name,
    code: row.code,
    enabled: row.enabled === 1,
    removeEnabled: row.remove_enabled === 1,
    intervalMinutes: row.interval_minutes,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastError: row.last_error,
    repoCount: row.repo_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseJson<T>(text: string | null, parse: (value: unknown) => T): T | null {
  if (text === null) {
    return null;
  }
  try {
    return parse(JSON.parse(text));
  } catch {
    // A row written by a different version. The run still lists; its detail does not.
    return null;
  }
}

function toRun(row: RunRow): ScriptRun {
  return {
    id: row.id,
    trigger: row.trigger as ScriptRunTrigger,
    dryRun: row.trigger === "dry_run",
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    outcome: row.outcome === "success" ? "success" : "error",
    error: row.error,
    logs: row.logs,
    logsTruncated: row.logs_truncated === 1,
    plan: parseJson(row.plan, (value) => scriptPlanSchema.parse(value)),
    applied: parseJson(row.applied, (value) => scriptRunSchema.shape.applied.parse(value)),
  };
}

/** Random, so an id is never handed out twice, whatever rows were deleted in between. */
export function generateScriptUid(): string {
  const bytes = randomBytes(UID_LENGTH);
  let out = "";
  for (const byte of bytes) {
    // 252 is the largest multiple of 36 that fits a byte; above it would bias.
    out += UID_ALPHABET[byte % UID_ALPHABET.length] ?? "a";
  }
  return out;
}

function identityOf(script: Script, removeEnabled = script.removeEnabled): ScriptIdentity {
  return {
    id: script.id,
    uid: script.uid,
    name: script.name,
    intervalMinutes: script.intervalMinutes,
    removeEnabled,
  };
}

export interface ScriptService {
  list(): Script[];
  get(id: number): Script;
  /** Type check, then dry run when clean. Saves nothing and records nothing unless `scriptId`. */
  check(input: { code: string; scriptId?: number; removeEnabled?: boolean }): Promise<ScriptCheck>;
  create(input: CreateScript): Promise<{ script: Script; check: ScriptCheck }>;
  update(id: number, patch: UpdateScript): Promise<{ script: Script; check: ScriptCheck | null }>;
  remove(id: number): void;
  run(id: number, options: { trigger: ScriptRunTrigger }): Promise<ScriptRun>;
  runs(id: number): ScriptRun[];
  /** Runs every enabled script whose time has come, one after another. */
  runDue(): Promise<ScriptRun[]>;
}

export function createScriptService(deps: ScriptServiceDeps): ScriptService {
  const { db, events } = deps;
  const log = deps.log.child({ mod: "scripts" });
  const now = deps.now ?? Date.now;
  const typecheck = deps.typecheck ?? typecheckScript;
  /** One REAL run of a script at a time: two would plan against the same rows and both apply. */
  const running = new Set<number>();

  const find = (id: number): Script | undefined => {
    const row = db.get<ScriptRow>(`${SCRIPT_SQL} WHERE scripts.id = ?`, id);
    return row === undefined ? undefined : toScript(row);
  };
  const get = (id: number): Script => {
    const script = find(id);
    if (script === undefined) {
      throw notFound("Script", id);
    }
    return script;
  };

  /** Refuses code that does not type check, with the diagnostics for the editor. */
  const assertCompiles = async (code: string): Promise<void> => {
    const diagnostics = await typecheck(code);
    if (diagnostics.length > 0) {
      throw invalid("The script has errors, so it was not saved.", { diagnostics });
    }
  };

  const recordRun = (scriptId: number, run: ScriptRun): ScriptRun => {
    const at = now();
    const id = db.run(
      `INSERT INTO script_runs
         (script_id, trigger, started_at, finished_at, outcome, error, logs, logs_truncated,
          plan, applied, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      scriptId,
      run.trigger,
      run.startedAt,
      run.finishedAt,
      run.outcome,
      run.error,
      run.logs,
      run.logsTruncated ? 1 : 0,
      run.plan === null ? null : JSON.stringify(run.plan),
      run.applied === null ? null : JSON.stringify(run.applied),
      at,
      at,
    ).lastInsertRowid;
    db.run(
      `DELETE FROM script_runs WHERE script_id = ? AND id NOT IN
         (SELECT id FROM script_runs WHERE script_id = ? ORDER BY id DESC LIMIT ?)`,
      scriptId,
      scriptId,
      SCRIPT_RUNS_KEPT,
    );
    return { ...run, id };
  };

  /**
   * Apply a plan. Each entry stands alone: one refused import or one failed
   * delete is reported in `failed` and the rest still happens, because by now
   * the output was valid and the entries are independent.
   */
  const apply = async (
    script: Script,
    admin: User,
    detail: ScriptPlanDetail,
  ): Promise<NonNullable<ScriptRun["applied"]>> => {
    const applied: NonNullable<ScriptRun["applied"]> = {
      added: 0,
      updated: 0,
      removed: 0,
      failed: [],
    };
    const fail = (ref: string, error: unknown, fallback: string): void => {
      applied.failed.push({
        ref,
        reason: error instanceof DomainError ? error.message : fallback,
      });
      if (!(error instanceof DomainError)) {
        log.warn({ scriptId: script.id, err: error }, "a script change could not be applied");
      }
    };
    /** Settings and the paused state, on a repo that is this script's. */
    const configure = (
      repoId: number,
      settings: Record<string, unknown>,
      state: "active" | "paused" | undefined,
    ): void => {
      if (Object.keys(settings).length > 0) {
        putScopeSettings(db, "repo", repoId, settings);
      }
      if (state !== undefined) {
        updateRepo(db, repoId, { state }, { viewer: admin });
      }
    };

    /** Fork backup on a repo that is this script's. The message says what went wrong. */
    const setForkSync = async (
      repoId: number,
      forkSync: ScriptForkSync,
    ): Promise<{ ok: true } | { ok: false; reason: string }> => {
      if (deps.forkSyncs === undefined) {
        return { ok: false, reason: "Fork backup is not available here." };
      }
      try {
        await deps.forkSyncs.update(repoId, forkSync);
        return { ok: true };
      } catch (error) {
        if (!(error instanceof DomainError)) {
          log.warn({ scriptId: script.id, repoId, err: error }, "fork backup could not be set");
        }
        return {
          ok: false,
          reason: error instanceof DomainError ? error.message : "Fork backup could not be set.",
        };
      }
    };

    // Deleted while it ran: there is no script left for a repository to belong
    // to, so nothing of this run is applied.
    if (find(script.id) === undefined) {
      return applied;
    }

    if (detail.adds.length > 0) {
      const committed = await commitImport(
        db,
        admin,
        detail.adds.map((add) => add.line).join("\n"),
        { now: now() },
      );
      for (const [index, add] of detail.adds.entries()) {
        const line = committed.results[index];
        if (line === undefined || line.action === "failed" || line.repoId === undefined) {
          applied.failed.push({
            ref: add.url,
            reason: line?.message ?? "Could not import this repository.",
          });
          continue;
        }
        if (line.action !== "created") {
          // It appeared between the plan and now. Whoever made it keeps it.
          applied.failed.push({
            ref: add.url,
            reason: "Already backed up, and not added by this script. Nothing is changed.",
          });
          continue;
        }
        // The one place a repository becomes a script's: on creation, by it.
        db.run("UPDATE repos SET script_id = ? WHERE id = ?", script.id, line.repoId);
        applied.added += 1;
        try {
          configure(line.repoId, add.settings, add.paused === true ? "paused" : undefined);
        } catch (error) {
          fail(add.url, error, "Added, but its settings could not be applied.");
        }
        events.publish("repo.created", { repoId: line.repoId });
        if (add.forkSync !== undefined) {
          const set = await setForkSync(line.repoId, add.forkSync);
          if (!set.ok) {
            applied.failed.push({
              ref: add.url,
              reason: `Added, but fork backup was not turned on. ${set.reason}`,
            });
          }
        }
      }
    }

    for (const update of detail.updates) {
      try {
        // Re-checked at the moment of the write: only this script's own repo.
        const own = db.get<{ id: number }>(
          "SELECT id FROM repos WHERE id = ? AND script_id = ?",
          update.repoId,
          script.id,
        );
        if (own === undefined) {
          applied.failed.push({ ref: update.url, reason: "No longer one of this script's." });
          continue;
        }
        const configured = Object.keys(update.settings).length > 0 || update.state !== undefined;
        configure(update.repoId, update.settings, update.state);
        let forkSyncSet = false;
        if (update.forkSync !== undefined) {
          const set = await setForkSync(update.repoId, update.forkSync);
          forkSyncSet = set.ok;
          if (!set.ok) {
            applied.failed.push({
              ref: update.url,
              reason: `Fork backup was not changed. ${set.reason}`,
            });
          }
        }
        if (configured || forkSyncSet) {
          applied.updated += 1;
          events.publish("repo.updated", { repoId: update.repoId });
        }
      } catch (error) {
        fail(update.url, error, "Could not update this repository.");
      }
    }

    // The switch is read again from the row, not trusted from the plan: it is
    // the only thing standing between a script and a delete.
    const removeEnabled = find(script.id)?.removeEnabled ?? false;
    for (const removal of detail.removes) {
      try {
        const own = db.get<{ id: number; owner_user_id: number | null }>(
          "SELECT id, owner_user_id FROM repos WHERE id = ? AND script_id = ?",
          removal.repoId,
          script.id,
        );
        if (!removeEnabled || own === undefined) {
          applied.failed.push({
            ref: removal.url,
            reason: removeEnabled
              ? "No longer one of this script's."
              : "Removing repositories is off for this script.",
          });
          continue;
        }
        const audience = repoAudience(db, removal.repoId);
        // Nothing awaits between the ownership check above and the DELETE
        // inside deleteRepo, so the row cannot change hands in between.
        await deleteRepo(db, removal.repoId, { withFiles: true, removeFiles: deps.removeFiles });
        applied.removed += 1;
        events.publish("repo.deleted", { repoId: removal.repoId }, { audience });
        if (own.owner_user_id !== null) {
          refreshCapState(db, own.owner_user_id);
        }
        log.warn(
          { scriptId: script.id, repoId: removal.repoId, url: removal.url },
          "custom script removed a repository and its backup",
        );
      } catch (error) {
        fail(removal.url, error, "Could not remove this repository.");
      }
    }
    return applied;
  };

  /** Sandbox, plan and (for a real run) apply. Never throws for anything the script did. */
  const execute = async (
    code: string,
    identity: ScriptIdentity,
    script: Script | null,
    trigger: ScriptRunTrigger,
  ): Promise<ScriptRun> => {
    const startedAt = now();
    const dryRun = trigger === "dry_run";
    const admin = getAdminUser(db);
    const inputs = buildScriptInputs(db, identity, { now: startedAt, dryRun });
    const result = await deps.sandbox({ code, mine: inputs.mine, context: inputs.context });

    const base = {
      id: null,
      trigger,
      dryRun,
      startedAt,
      logs: result.logs,
      logsTruncated: result.logsTruncated,
    };
    const failed = (error: string, plan: ScriptPlan | null = null): ScriptRun => ({
      ...base,
      finishedAt: now(),
      outcome: "error",
      error,
      plan,
      applied: null,
    });

    if (!result.ok) {
      return failed(result.error ?? "The script failed.");
    }
    let detail: ScriptPlanDetail;
    try {
      detail = planScript(
        db,
        admin,
        identity,
        result.result,
        deps.forkSyncs === undefined ? {} : { forkSyncSupports: deps.forkSyncs.supports },
      );
    } catch (error) {
      if (error instanceof ScriptOutputError) {
        return failed(error.message);
      }
      throw error;
    }
    if (dryRun || script === null) {
      return {
        ...base,
        finishedAt: now(),
        outcome: "success",
        error: null,
        plan: detail.plan,
        applied: null,
      };
    }
    const applied = await apply(script, admin, detail);
    return {
      ...base,
      finishedAt: now(),
      outcome: "success",
      error: null,
      plan: detail.plan,
      applied,
    };
  };

  /** One run of a saved script, recorded, with the schedule moved on for a real one. */
  const runSaved = async (
    script: Script,
    trigger: ScriptRunTrigger,
    overrides: { code?: string; removeEnabled?: boolean; record?: boolean } = {},
  ): Promise<ScriptRun> => {
    // Only real runs exclude each other. A dry run writes nothing, and the
    // one a save does must not be refused because the schedule got there first.
    const exclusive = trigger !== "dry_run";
    if (exclusive) {
      if (running.has(script.id)) {
        throw conflict("This script is already running. Try again when it has finished.");
      }
      running.add(script.id);
    }
    try {
      const run = await execute(
        overrides.code ?? script.code,
        identityOf(script, overrides.removeEnabled),
        script,
        trigger,
      );
      // The script may have been deleted while it ran; then there is nothing to record on.
      if (find(script.id) === undefined || overrides.record === false) {
        return run;
      }
      if (trigger !== "dry_run") {
        const at = now();
        const current = get(script.id);
        const failedCount = run.applied?.failed.length ?? 0;
        const waitMinutes =
          run.outcome === "success"
            ? current.intervalMinutes
            : Math.min(current.intervalMinutes, FAILED_SCRIPT_RETRY_MINUTES);
        db.run(
          "UPDATE scripts SET last_run_at = ?, last_error = ?, next_run_at = ?, updated_at = ? WHERE id = ?",
          at,
          // A run that applied only part of its plan is not an error, but the
          // list must not look clean while the history holds refusals.
          run.error ??
            (failedCount > 0
              ? `${String(failedCount)} of this run's changes could not be applied. See its history.`
              : null),
          current.enabled ? at + waitMinutes * MINUTE_MS : null,
          at,
          script.id,
        );
        log.info(
          {
            scriptId: script.id,
            trigger,
            outcome: run.outcome,
            added: run.applied?.added ?? 0,
            updated: run.applied?.updated ?? 0,
            removed: run.applied?.removed ?? 0,
            failed: run.applied?.failed.length ?? 0,
          },
          "custom script ran",
        );
      }
      return recordRun(script.id, run);
    } finally {
      if (exclusive) {
        running.delete(script.id);
      }
    }
  };

  const check: ScriptService["check"] = async (input) => {
    const diagnostics = await typecheck(input.code);
    if (diagnostics.length > 0) {
      return { diagnostics, run: null };
    }
    if (input.scriptId !== undefined) {
      // Checked as that script: its own repositories are `mine`. Not
      // recorded, because this code is not what is saved.
      const script = get(input.scriptId);
      const run = await runSaved(script, "dry_run", {
        code: input.code,
        removeEnabled: input.removeEnabled ?? script.removeEnabled,
        record: false,
      });
      return { diagnostics, run };
    }
    const run = await execute(
      input.code,
      {
        id: null,
        uid: "unsaved",
        name: "Unsaved script",
        intervalMinutes: 0,
        removeEnabled: input.removeEnabled ?? false,
      },
      null,
      "dry_run",
    );
    return { diagnostics, run };
  };

  /** When an enabled script should next run, given when it last did. */
  const nextRunFor = (
    enabled: boolean,
    intervalMinutes: number,
    lastRunAt: number | null,
    at: number,
  ): number | null => {
    if (!enabled) {
      return null;
    }
    return lastRunAt === null ? at : Math.max(at, lastRunAt + intervalMinutes * MINUTE_MS);
  };

  return {
    list: () =>
      db
        .all<ScriptRow>(`${SCRIPT_SQL} ORDER BY scripts.name COLLATE NOCASE, scripts.id`)
        .map(toScript),
    get,
    check,

    async create(input) {
      await assertCompiles(input.code);
      const at = now();
      const id = db.run(
        `INSERT INTO scripts
           (uid, name, code, enabled, remove_enabled, interval_minutes, next_run_at,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        generateScriptUid(),
        input.name,
        input.code,
        input.enabled ? 1 : 0,
        input.removeEnabled ? 1 : 0,
        input.intervalMinutes,
        nextRunFor(input.enabled, input.intervalMinutes, null, at),
        at,
        at,
      ).lastInsertRowid;
      log.info({ scriptId: id, enabled: input.enabled }, "custom script created");
      const run = await runSaved(get(id), "dry_run");
      return { script: get(id), check: { diagnostics: [], run } };
    },

    async update(id, patch) {
      const before = get(id);
      if (patch.code !== undefined && patch.code !== before.code) {
        await assertCompiles(patch.code);
      }
      const after = {
        name: patch.name ?? before.name,
        code: patch.code ?? before.code,
        enabled: patch.enabled ?? before.enabled,
        removeEnabled: patch.removeEnabled ?? before.removeEnabled,
        intervalMinutes: patch.intervalMinutes ?? before.intervalMinutes,
      };
      const at = now();
      const rescheduled =
        after.enabled !== before.enabled || after.intervalMinutes !== before.intervalMinutes;
      db.run(
        `UPDATE scripts SET name = ?, code = ?, enabled = ?, remove_enabled = ?,
                interval_minutes = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
        after.name,
        after.code,
        after.enabled ? 1 : 0,
        after.removeEnabled ? 1 : 0,
        after.intervalMinutes,
        rescheduled
          ? nextRunFor(after.enabled, after.intervalMinutes, before.lastRunAt, at)
          : before.nextRunAt,
        at,
        id,
      );
      log.info(
        {
          scriptId: id,
          codeChanged: after.code !== before.code,
          enabled: after.enabled,
          removeEnabled: after.removeEnabled,
        },
        "custom script updated",
      );
      // A dry run only says something new when what it depends on changed.
      if (after.code === before.code && after.removeEnabled === before.removeEnabled) {
        return { script: get(id), check: null };
      }
      const run = await runSaved(get(id), "dry_run");
      return { script: get(id), check: { diagnostics: [], run } };
    },

    remove(id) {
      get(id);
      // repos.script_id is ON DELETE SET NULL: what it added stays, as ordinary repos.
      db.run("DELETE FROM scripts WHERE id = ?", id);
      log.info({ scriptId: id }, "custom script deleted; its repositories were kept");
    },

    run: (id, options) => runSaved(get(id), options.trigger),

    runs(id) {
      get(id);
      return db
        .all<RunRow>(
          "SELECT * FROM script_runs WHERE script_id = ? ORDER BY id DESC LIMIT ?",
          id,
          SCRIPT_RUNS_KEPT,
        )
        .map(toRun);
    },

    async runDue() {
      const due = db.all<{ id: number }>(
        "SELECT id FROM scripts WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at, id",
        now(),
      );
      const out: ScriptRun[] = [];
      for (const { id } of due) {
        const script = find(id);
        if (script === undefined || !script.enabled || running.has(id)) {
          continue;
        }
        try {
          out.push(await runSaved(script, "schedule"));
        } catch (error) {
          // One broken script must not stop the ones after it.
          log.error({ scriptId: id, err: error }, "custom script run failed unexpectedly");
        }
      }
      return out;
    },
  };
}
