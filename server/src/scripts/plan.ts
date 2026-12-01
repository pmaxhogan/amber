import {
  parseSettingsPatch,
  scriptOutputSchema,
  type ParsedRepoUrl,
  type ScriptPlan,
  type SettingKey,
} from "@amber/shared";
import type { Db } from "../db/db.ts";
import { findForge } from "../domain/forges.ts";
import { previewImport } from "../domain/importer.ts";
import { normalizeRepoPath } from "../domain/repos.ts";
import { getScopeSettings } from "../domain/settings.ts";
import type { User } from "../domain/users.ts";
import { repoUrl, SCRIPT_SETTING_KEYS, type ScriptIdentity } from "./inputs.ts";

/**
 * From what a script returned to what would change. ONE function for the dry
 * run and the real run: the preview shown on save is this plan, and a run
 * applies this plan (scripts/apply.ts), so the two cannot disagree about what
 * a given output means. It reads the database and writes nothing.
 *
 * The rules (docs/ARCHITECTURE.md, "Custom scripts"):
 * - The output is validated as a whole first. Anything malformed, a wrong
 *   key, a bad setting value, is an error and nothing is planned.
 * - An upsert of a URL Amber does not have is an ADD.
 * - An upsert of a repository THIS script added is an UPDATE of exactly the
 *   fields it names that differ, or nothing.
 * - An upsert of a repository anything else added changes nothing. It is the
 *   idempotent-import rule: naming a repo is never a way to take it over.
 * - A removal is planned only for a repository this script added, and only
 *   while the script's "Enable removing repos" switch is on. With the switch
 *   off the list is counted and ignored, whatever is in it.
 */

export class ScriptOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScriptOutputError";
  }
}

/** What an add or update carries past the plan, for apply. */
export interface PlannedUpsert {
  /** The line handed to the importer, as the script wrote it (trimmed). */
  line: string;
  url: string;
  paused: boolean | undefined;
  settings: Partial<Record<SettingKey, unknown>>;
}

export interface PlannedUpdate {
  repoId: number;
  url: string;
  state: "active" | "paused" | undefined;
  settings: Partial<Record<SettingKey, unknown>>;
}

export interface ScriptPlanDetail {
  plan: ScriptPlan;
  adds: PlannedUpsert[];
  updates: PlannedUpdate[];
  removes: { repoId: number; url: string }[];
}

interface RepoRef {
  id: number;
  script_id: number | null;
  state: string;
  disk_usage_bytes: number | null;
  protocol: "https" | "http";
  host: string;
  port: number | null;
  path: string;
}

const REPO_REF_SQL = `SELECT repos.id, repos.script_id, repos.state, repos.disk_usage_bytes,
         forges.protocol, forges.host, forges.port, repos.path
    FROM repos JOIN forges ON forges.id = repos.forge_id`;

const NOT_THIS_SCRIPTS = "Already backed up, and not added by this script. Nothing is changed.";
const NOT_REMOVABLE = "Not added by this script, so it cannot remove it.";

/**
 * How an entry that came to nothing is named in the plan. The plan is stored,
 * returned by the API and shown in the history, and a script may well return
 * `https://user:token@host/x`: everything before the `@` of the authority is
 * masked, the user name included, since a bare token is often written there.
 */
export function entryRef(raw: string | number): string {
  return String(raw)
    .trim()
    .replace(/^((?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)?)[^/?#\s]*@/, "$1***@")
    .slice(0, 300);
}

function issueText(error: { issues: { path: PropertyKey[]; message: string }[] }): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => {
      const path = issue.path.map(String).join(".");
      return path === "" ? issue.message : `${path}: ${issue.message}`;
    })
    .join("; ");
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** A single repository line, parsed and checked the way the Import page would. */
function parseLine(
  db: Db,
  admin: User,
  raw: string,
): { ok: true; line: string; parsed: ParsedRepoUrl } | { ok: false; reason: string } {
  const line = raw.trim();
  if (line === "" || /[\r\n]/.test(line) || line.startsWith("#")) {
    return { ok: false, reason: "Not a repository URL." };
  }
  const results = previewImport(db, admin, line).results;
  const result = results[0];
  if (results.length !== 1 || result === undefined) {
    return { ok: false, reason: "Not a repository URL." };
  }
  const parsed = result.parsed;
  if (result.status === "error" || parsed === undefined) {
    return { ok: false, reason: result.message ?? "Not a repository URL." };
  }
  if (result.target === "namespace") {
    return {
      ok: false,
      reason:
        "This names a whole user or organization. A script adds repositories one by one; " +
        "use Account Sync for a namespace.",
    };
  }
  return { ok: true, line, parsed };
}

function findRepoRef(
  db: Db,
  parsed: Pick<ParsedRepoUrl, "protocol" | "host" | "port" | "path">,
): RepoRef | undefined {
  const forge = findForge(db, parsed.protocol, parsed.host, parsed.port);
  if (forge === undefined) {
    return undefined;
  }
  return db.get<RepoRef>(
    `${REPO_REF_SQL} WHERE repos.forge_id = ? AND repos.path = ?`,
    forge.id,
    normalizeRepoPath(parsed.path),
  );
}

/**
 * Plan a script's output. Throws ScriptOutputError when the output as a whole
 * is unusable; per-entry problems (a URL that does not parse, a repository
 * that is not the script's) land in `plan.skipped` with the reason.
 */
export function planScript(
  db: Db,
  admin: User,
  script: ScriptIdentity,
  output: unknown,
): ScriptPlanDetail {
  const parsedOutput = scriptOutputSchema.safeParse(output ?? null);
  if (!parsedOutput.success) {
    throw new ScriptOutputError(
      `The script returned something Amber does not understand. ${issueText(parsedOutput.error)}`,
    );
  }
  const upserts = parsedOutput.data?.upsert ?? [];
  const removals = parsedOutput.data?.remove ?? [];

  // Settings are validated for every entry before anything is planned, so one
  // bad value fails the run instead of half applying it.
  const wanted = upserts.map((entry, index) => {
    const item = typeof entry === "string" ? { url: entry } : entry;
    const settings = parseSettingsPatch("repo", item.settings ?? {});
    if (!settings.ok) {
      const detail = Object.entries(settings.errors)
        .map(([key, message]) => `${key}: ${message}`)
        .join("; ");
      throw new ScriptOutputError(`upsert.${String(index)}.settings is not valid. ${detail}`);
    }
    return {
      url: item.url,
      paused: item.paused,
      settings: settings.value as Partial<Record<SettingKey, unknown>>,
    };
  });

  const plan: ScriptPlan = {
    add: [],
    update: [],
    remove: [],
    unchanged: 0,
    skipped: [],
    removeIgnored: 0,
  };
  const adds: PlannedUpsert[] = [];
  const updates: PlannedUpdate[] = [];
  const removes: { repoId: number; url: string }[] = [];
  /** Canonical URLs the upsert list names: a repository cannot be in both lists. */
  const upserted = new Set<string>();

  for (const item of wanted) {
    const line = parseLine(db, admin, item.url);
    if (!line.ok) {
      plan.skipped.push({ ref: entryRef(item.url), reason: line.reason });
      continue;
    }
    const url = line.parsed.canonicalUrl;
    if (upserted.has(url)) {
      plan.skipped.push({ ref: url, reason: "Listed more than once. The first entry is used." });
      continue;
    }
    upserted.add(url);

    const existing = findRepoRef(db, line.parsed);
    if (existing === undefined) {
      const settings: Partial<Record<SettingKey, unknown>> = {};
      for (const [key, value] of Object.entries(item.settings)) {
        // Clearing an override on a repository that has none yet is nothing.
        if (value !== null) {
          settings[key as SettingKey] = value;
        }
      }
      adds.push({ line: line.line, url, paused: item.paused, settings });
      plan.add.push({ url, paused: item.paused === true, settings });
      continue;
    }
    if (script.id === null || existing.script_id !== script.id) {
      plan.skipped.push({ ref: url, reason: NOT_THIS_SCRIPTS });
      continue;
    }

    const changes: ScriptPlan["update"][number]["changes"] = [];
    let state: PlannedUpdate["state"];
    if (item.paused !== undefined && item.paused !== (existing.state === "paused")) {
      state = item.paused ? "paused" : "active";
      changes.push({ field: "paused", from: existing.state === "paused", to: item.paused });
    }
    const overrides = getScopeSettings(db, "repo", existing.id) as Partial<
      Record<SettingKey, unknown>
    >;
    const settings: Partial<Record<SettingKey, unknown>> = {};
    for (const key of SCRIPT_SETTING_KEYS) {
      if (!Object.hasOwn(item.settings, key)) {
        continue;
      }
      const to = item.settings[key] ?? null;
      const from = overrides[key] ?? null;
      if (!sameValue(from, to)) {
        settings[key] = to;
        changes.push({ field: key, from, to });
      }
    }
    if (changes.length === 0) {
      plan.unchanged += 1;
      continue;
    }
    updates.push({ repoId: existing.id, url, state, settings });
    plan.update.push({ repoId: existing.id, url, changes });
  }

  if (!script.removeEnabled) {
    plan.removeIgnored = removals.length;
    return { plan, adds, updates, removes };
  }

  const removing = new Set<number>();
  for (const entry of removals) {
    const ref = entryRef(entry);
    let target: RepoRef | undefined;
    if (typeof entry === "number") {
      target = db.get<RepoRef>(`${REPO_REF_SQL} WHERE repos.id = ?`, entry);
    } else {
      const line = parseLine(db, admin, entry);
      if (!line.ok) {
        plan.skipped.push({ ref, reason: line.reason });
        continue;
      }
      target = findRepoRef(db, line.parsed);
    }
    if (target === undefined) {
      plan.skipped.push({
        ref,
        reason: "Amber does not back this up, so there is nothing to remove.",
      });
      continue;
    }
    const url = repoUrl(target);
    if (script.id === null || target.script_id !== script.id) {
      plan.skipped.push({ ref: url, reason: NOT_REMOVABLE });
      continue;
    }
    if (upserted.has(url)) {
      plan.skipped.push({
        ref: url,
        reason: "Listed in both upsert and remove. It is kept.",
      });
      continue;
    }
    if (removing.has(target.id)) {
      continue;
    }
    removing.add(target.id);
    removes.push({ repoId: target.id, url });
    plan.remove.push({ repoId: target.id, url, diskUsageBytes: target.disk_usage_bytes });
  }

  return { plan, adds, updates, removes };
}
