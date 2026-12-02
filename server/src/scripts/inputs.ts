import {
  buildCanonicalUrl,
  settingKeysForScope,
  type ResolvedSettings,
  type SettingKey,
} from "@amber/shared";
import type { Db } from "../db/db.ts";
import { getScopeSettings, resolveSettingsForRepos } from "../domain/settings.ts";

/**
 * The two arguments a custom script is called with. The shapes are declared,
 * for the script's author and the type check, in SCRIPT_TYPES_DTS (shared);
 * the interfaces below are the same shapes for this side, and a test compiles
 * a value of each against those declarations so the two cannot drift.
 *
 * A script runs as the admin, so it sees every repository. Nothing here is a
 * credential, an account, an owner's email or an error message of a repo the
 * script did not add: `lastError` is only on the script's own repositories.
 */

export interface ScriptRepoInput {
  id: number;
  url: string;
  host: string;
  path: string;
  name: string;
  state: "active" | "paused";
  isPrivate: boolean;
  stars: number | null;
  forkParent: string | null;
  gone: boolean;
  lastSyncAt: number | null;
  lastSuccessAt: number | null;
  lastOutcome: "success" | "error" | "canceled" | null;
  diskUsageBytes: number | null;
  defaultBranch: string | null;
  createdAt: number;
  scriptId: string | null;
}

export type RepoScopeSettings = Partial<Record<SettingKey, unknown>>;

export interface ScriptOwnedRepoInput extends ScriptRepoInput {
  nextSyncAt: number | null;
  lastSeenAt: number | null;
  goneAt: number | null;
  consecutiveFailures: number;
  lastError: string | null;
  lastErrorKind: string | null;
  starsCheckedAt: number | null;
  settings: RepoScopeSettings;
  overrides: RepoScopeSettings;
  forkSync: ScriptForkSyncInput | null;
}

export interface ScriptForkSyncInput {
  enabled: boolean;
  intervalMinutes: number;
  maxForks: number;
}

/** A repository's fork backup row, as a script sees it and as a plan compares it. */
export function forkSyncInput(db: Db, repoId: number): ScriptForkSyncInput | null {
  const row = db.get<{ enabled: number; interval_minutes: number; max_forks: number }>(
    "SELECT enabled, interval_minutes, max_forks FROM fork_syncs WHERE repo_id = ?",
    repoId,
  );
  return row === undefined
    ? null
    : {
        enabled: row.enabled === 1,
        intervalMinutes: row.interval_minutes,
        maxForks: row.max_forks,
      };
}

export interface ScriptContextInput {
  script: { id: string; name: string; intervalMinutes: number; removeEnabled: boolean };
  now: number;
  dryRun: boolean;
  repos: ScriptRepoInput[];
}

export interface ScriptInputs {
  mine: ScriptOwnedRepoInput[];
  context: ScriptContextInput;
}

/** Who the script is, for the run. `id` is null for code that was never saved. */
export interface ScriptIdentity {
  id: number | null;
  uid: string;
  name: string;
  intervalMinutes: number;
  removeEnabled: boolean;
}

interface InputRow {
  id: number;
  protocol: "https" | "http";
  host: string;
  port: number | null;
  path: string;
  display_name: string;
  state: string;
  is_private: number;
  stars: number | null;
  stars_checked_at: number | null;
  fork_parent: string | null;
  fork_known: number;
  gone_at: number | null;
  last_sync_at: number | null;
  last_success_at: number | null;
  last_seen_at: number | null;
  next_sync_at: number | null;
  consecutive_failures: number;
  last_error: string | null;
  disk_usage_bytes: number | null;
  default_branch: string | null;
  created_at: number;
  script_id: number | null;
  script_uid: string | null;
  last_outcome: string | null;
  last_error_kind: string | null;
}

/** The settings a script may read and set: the ones storable on a repository. */
export const SCRIPT_SETTING_KEYS: readonly SettingKey[] = settingKeysForScope("repo");

function pickRepoScope(values: Partial<ResolvedSettings>): RepoScopeSettings {
  const out: RepoScopeSettings = {};
  for (const key of SCRIPT_SETTING_KEYS) {
    if (values[key] !== undefined) {
      out[key] = values[key];
    }
  }
  return out;
}

export function repoUrl(row: Pick<InputRow, "protocol" | "host" | "port" | "path">): string {
  return buildCanonicalUrl(row.protocol, row.host, row.port, row.path);
}

export function buildScriptInputs(
  db: Db,
  script: ScriptIdentity,
  run: { now: number; dryRun: boolean },
): ScriptInputs {
  const rows = db.all<InputRow>(
    `SELECT repos.id, forges.protocol, forges.host, forges.port, repos.path, repos.display_name,
            repos.state, repos.is_private, repos.stars, repos.stars_checked_at, repos.fork_parent,
            repos.fork_known, repos.gone_at, repos.last_sync_at, repos.last_success_at,
            repos.last_seen_at, repos.next_sync_at, repos.consecutive_failures, repos.last_error,
            repos.disk_usage_bytes, repos.default_branch, repos.created_at, repos.script_id,
            scripts.uid AS script_uid,
            (SELECT outcome FROM sync_runs WHERE repo_id = repos.id
              ORDER BY started_at DESC, id DESC LIMIT 1) AS last_outcome,
            (SELECT error_kind FROM sync_runs WHERE repo_id = repos.id
              ORDER BY started_at DESC, id DESC LIMIT 1) AS last_error_kind
       FROM repos
       JOIN forges ON forges.id = repos.forge_id
       LEFT JOIN scripts ON scripts.id = repos.script_id
      ORDER BY repos.id`,
  );

  const basic = (row: InputRow): ScriptRepoInput => ({
    id: row.id,
    url: repoUrl(row),
    host: row.host,
    path: row.path,
    name: row.display_name,
    state: row.state === "paused" ? "paused" : "active",
    isPrivate: row.is_private !== 0,
    stars: row.stars,
    forkParent: row.fork_known === 1 ? row.fork_parent : null,
    gone: row.gone_at !== null,
    lastSyncAt: row.last_sync_at,
    lastSuccessAt: row.last_success_at,
    lastOutcome: (row.last_outcome as ScriptRepoInput["lastOutcome"]) ?? null,
    diskUsageBytes: row.disk_usage_bytes,
    defaultBranch: row.default_branch,
    createdAt: row.created_at,
    scriptId: row.script_uid,
  });

  const ownRows = script.id === null ? [] : rows.filter((row) => row.script_id === script.id);
  const resolved = resolveSettingsForRepos(
    db,
    ownRows.map((row) => row.id),
  );
  const mine = ownRows.map((row): ScriptOwnedRepoInput => ({
    ...basic(row),
    nextSyncAt: row.next_sync_at,
    lastSeenAt: row.last_seen_at,
    goneAt: row.gone_at,
    consecutiveFailures: row.consecutive_failures,
    lastError: row.last_error,
    lastErrorKind: row.last_outcome === "error" ? row.last_error_kind : null,
    starsCheckedAt: row.stars_checked_at,
    settings: pickRepoScope(resolved.get(row.id) ?? {}),
    overrides: pickRepoScope(getScopeSettings(db, "repo", row.id)),
    forkSync: forkSyncInput(db, row.id),
  }));

  return {
    mine,
    context: {
      script: {
        id: script.uid,
        name: script.name,
        intervalMinutes: script.intervalMinutes,
        removeEnabled: script.removeEnabled,
      },
      now: run.now,
      dryRun: run.dryRun,
      repos: rows.map(basic),
    },
  };
}
