import "./zodSetup.ts";
import { z } from "zod";
import { epochMsSchema, idSchema } from "./apiTypes.ts";
import { FORK_SYNC_INTERVAL_MINUTES_MAX, FORK_SYNC_MAX_FORKS_MAX } from "./forkSyncTypes.ts";

/**
 * Custom scripts: the admin's own JavaScript, run in a sandbox on a schedule,
 * that decides what Amber backs up. This file is the whole contract: what a
 * script is handed and may return (SCRIPT_TYPES_DTS, scriptOutputSchema) and
 * the wire shapes of /api/scripts. See "Custom scripts" in
 * docs/ARCHITECTURE.md.
 */

// ---------------------------------------------------------------------------
// What a script sees
// ---------------------------------------------------------------------------

/**
 * The declarations every script is type checked against, and the reference
 * the page shows next to the editor. Global on purpose: a script has nothing
 * to import. The server builds values of these shapes in scripts/inputs.ts,
 * and a test there keeps the two in step.
 */
export const SCRIPT_TYPES_DTS = `/** A repository as the Repos page shows it. */
interface AmberRepo {
  /** Amber's id for the repository. Stable until it is removed. */
  id: number;
  /** Credential-free clone URL, e.g. "https://github.com/nodejs/node". */
  url: string;
  /** Forge host, lower case, e.g. "github.com". */
  host: string;
  /** Path on the forge, e.g. "nodejs/node". */
  path: string;
  /** Last path segment, e.g. "node". */
  name: string;
  state: "active" | "paused";
  /** The forge's own answer. True whenever that is not known. */
  isPrivate: boolean;
  /** Last reported star count (GitHub only), or null. */
  stars: number | null;
  /** The repository this one was forked from, as a path on the same forge, or null. */
  forkParent: string | null;
  /** True once Amber judged it gone upstream (deleted, taken down, made private). */
  gone: boolean;
  /** Epoch milliseconds, or null when it never happened. */
  lastSyncAt: number | null;
  lastSuccessAt: number | null;
  lastOutcome: "success" | "error" | "canceled" | null;
  diskUsageBytes: number | null;
  defaultBranch: string | null;
  createdAt: number;
  /** The id of the script that added it, or null when something else did. */
  scriptId: string | null;
}

/** The per-repository settings a script may set. Omitted keys are left alone. */
interface AmberRepoSettings {
  clone_mode?: "bare" | "full" | "shallow" | "mirror" | null;
  shallow_depth?: number | null;
  shallow_refs?: "all" | "default_branch" | null;
  sync_interval_minutes?: number | null;
  sync_enabled?: boolean | null;
  lfs_enabled?: boolean | null;
  paranoid?: boolean | null;
}

/** A repository this script added, in full. */
interface AmberOwnedRepo extends AmberRepo {
  nextSyncAt: number | null;
  /** The last time it was confirmed to exist upstream. */
  lastSeenAt: number | null;
  goneAt: number | null;
  consecutiveFailures: number;
  lastError: string | null;
  lastErrorKind: string | null;
  starsCheckedAt: number | null;
  /** The settings in effect, after every layer (repository, account, forge, global). */
  settings: {
    clone_mode: "bare" | "full" | "shallow" | "mirror";
    shallow_depth: number;
    shallow_refs: "all" | "default_branch";
    sync_interval_minutes: number;
    sync_enabled: boolean;
    lfs_enabled: boolean;
    paranoid: boolean;
  };
  /** Only what is set on the repository itself. */
  overrides: AmberRepoSettings;
  /** Fork backup on this repository, or null when it was never set. */
  forkSync: {
    enabled: boolean;
    intervalMinutes: number;
    maxForks: number;
  } | null;
}

/**
 * Fork backup: back up every fork of the repository, and their forks, on a
 * schedule. GitHub only, and never on a repository that is itself a fork.
 * Omitted keys are left alone; a new one starts at 1440 minutes and 1000 forks.
 */
interface AmberForkSync {
  enabled?: boolean;
  /** How often to look for new forks, 1 to 525600. */
  intervalMinutes?: number;
  /** The most forks it collects and adds, 1 to 100000. */
  maxForks?: number;
}

interface AmberContext {
  script: {
    /** This script's id, assigned when it was created. */
    id: string;
    name: string;
    intervalMinutes: number;
    /** Whether "Enable removing repos" is on. When off, \`remove\` is ignored. */
    removeEnabled: boolean;
  };
  /** Epoch milliseconds when this run started. */
  now: number;
  /** True for the dry run on save and for "Dry run": nothing will be changed. */
  dryRun: boolean;
  /** Every repository Amber backs up, whoever added it. */
  repos: AmberRepo[];
}

interface AmberUpsert {
  /** Anything the Import page accepts for one repository. */
  url: string;
  /** Pause or resume it. Omit to leave it alone (a new repository starts active). */
  paused?: boolean;
  /** Per-repository settings. null clears one back to the inherited value. */
  settings?: AmberRepoSettings;
  /** Turn fork backup on (true) or off (false), or set it in detail. Omit to leave it alone. */
  forkSync?: boolean | AmberForkSync;
}

interface AmberResult {
  /**
   * Repositories to back up. A URL Amber does not have is added. One this
   * script added earlier is updated when \`paused\`, \`settings\` or \`forkSync\` differ.
   * One that anything else added is left exactly as it is.
   */
  upsert?: Array<string | AmberUpsert>;
  /**
   * Repositories to delete, backup files included, by URL or id. Only ones
   * this script added, and only while "Enable removing repos" is on.
   */
  remove?: Array<string | number>;
}

/**
 * What a script exports by default. \`mine\` is every repository this script
 * added; \`context\` is everything else. Return nothing to change nothing.
 */
type AmberScript = (
  mine: AmberOwnedRepo[],
  context: AmberContext,
) => AmberResult | void | Promise<AmberResult | void>;
`;

/** What a new script starts as. */
export const SCRIPT_TEMPLATE = `/**
 * @param {AmberOwnedRepo[]} mine The repositories this script added, in full.
 * @param {AmberContext} context Every repository Amber backs up, and this run.
 * @returns {Promise<AmberResult>}
 */
export default async function (mine, context) {
  const wanted = ["https://github.com/nodejs/node"];

  return {
    upsert: wanted,
    // Ignored unless "Enable removing repos" is on for this script.
    remove: mine.filter((repo) => !wanted.includes(repo.url)).map((repo) => repo.url),
  };
}
`;

// ---------------------------------------------------------------------------
// What a script returns
// ---------------------------------------------------------------------------

/** More entries than this in one list is refused as a whole. */
export const SCRIPT_MAX_ENTRIES = 5000;

/** What a script may ask of fork backup on one repository. */
export const scriptForkSyncSchema = z.strictObject({
  enabled: z.boolean().optional(),
  intervalMinutes: z.number().int().min(1).max(FORK_SYNC_INTERVAL_MINUTES_MAX).optional(),
  maxForks: z.number().int().min(1).max(FORK_SYNC_MAX_FORKS_MAX).optional(),
});
export type ScriptForkSync = z.infer<typeof scriptForkSyncSchema>;

const scriptUpsertSchema = z.union([
  z.string().min(1).max(2048),
  z.strictObject({
    url: z.string().min(1).max(2048),
    paused: z.boolean().optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
    forkSync: z.union([z.boolean(), scriptForkSyncSchema]).optional(),
  }),
]);

/**
 * The returned object, validated before anything is planned. Strict: an
 * unknown key is far more likely a typo ("upserts") than something to ignore,
 * and silently ignoring it would look like a run that did nothing.
 */
export const scriptOutputSchema = z
  .strictObject({
    upsert: z.array(scriptUpsertSchema).max(SCRIPT_MAX_ENTRIES).optional(),
    remove: z
      .array(z.union([z.string().min(1).max(2048), idSchema]))
      .max(SCRIPT_MAX_ENTRIES)
      .optional(),
  })
  .nullable();
export type ScriptOutput = z.infer<typeof scriptOutputSchema>;

// ---------------------------------------------------------------------------
// /api/scripts
// ---------------------------------------------------------------------------

export const SCRIPT_NAME_MAX = 100;
export const SCRIPT_CODE_MAX = 200_000;
export const SCRIPT_INTERVAL_MINUTES_DEFAULT = 1440;
export const SCRIPT_INTERVAL_MINUTES_MAX = 525_600;

const scriptNameSchema = z.string().trim().min(1).max(SCRIPT_NAME_MAX);
const scriptCodeSchema = z.string().min(1).max(SCRIPT_CODE_MAX);
const scriptIntervalSchema = z.number().int().min(1).max(SCRIPT_INTERVAL_MINUTES_MAX);

export const scriptSchema = z.object({
  id: idSchema,
  /** Assigned at creation, never reused, and what the script sees as its own id. */
  uid: z.string().min(1),
  name: z.string(),
  code: z.string(),
  /** Runs on its schedule. Off: only "Run now" and dry runs. */
  enabled: z.boolean(),
  /** "Enable removing repos". Off: the `remove` list is ignored. */
  removeEnabled: z.boolean(),
  intervalMinutes: z.number().int().positive(),
  nextRunAt: epochMsSchema.nullable(),
  lastRunAt: epochMsSchema.nullable(),
  /** Why the last real run failed, or null when it succeeded or never ran. */
  lastError: z.string().nullable(),
  /** How many repositories it added that still exist. */
  repoCount: z.number().int().nonnegative(),
  createdAt: epochMsSchema,
  updatedAt: epochMsSchema,
});
export type Script = z.infer<typeof scriptSchema>;

export const scriptListResponseSchema = z.object({ rows: z.array(scriptSchema) });
export type ScriptListResponse = z.infer<typeof scriptListResponseSchema>;

export const createScriptSchema = z.strictObject({
  name: scriptNameSchema,
  code: scriptCodeSchema,
  intervalMinutes: scriptIntervalSchema.default(SCRIPT_INTERVAL_MINUTES_DEFAULT),
  /** Off unless asked for: a new script is reviewed (its dry run) before it runs alone. */
  enabled: z.boolean().default(false),
  removeEnabled: z.boolean().default(false),
});
export type CreateScript = z.infer<typeof createScriptSchema>;
export type CreateScriptInput = z.input<typeof createScriptSchema>;

export const updateScriptSchema = z.strictObject({
  name: scriptNameSchema.optional(),
  code: scriptCodeSchema.optional(),
  intervalMinutes: scriptIntervalSchema.optional(),
  enabled: z.boolean().optional(),
  removeEnabled: z.boolean().optional(),
});
export type UpdateScript = z.infer<typeof updateScriptSchema>;

/** One type or syntax error, 1-based, in the script's own source. */
export const scriptDiagnosticSchema = z.object({
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  message: z.string(),
});
export type ScriptDiagnostic = z.infer<typeof scriptDiagnosticSchema>;

const scriptSettingsRecordSchema = z.record(z.string(), z.unknown());

/** One field a run would change on a repository the script added. */
export const scriptChangeSchema = z.object({
  /** "paused", a setting key, or "forkSync.enabled" / ".intervalMinutes" / ".maxForks". */
  field: z.string(),
  from: z.unknown(),
  to: z.unknown(),
});

/**
 * What a script's output would do, worked out the same way for a dry run and
 * a real one (scripts/plan.ts), so the preview cannot drift from the run.
 */
export const scriptPlanSchema = z.object({
  add: z.array(
    z.object({
      url: z.string(),
      paused: z.boolean(),
      settings: scriptSettingsRecordSchema,
      /** Fork backup to turn on once it is added. Absent when the entry did not ask. */
      forkSync: scriptForkSyncSchema.optional(),
    }),
  ),
  update: z.array(
    z.object({
      repoId: idSchema,
      url: z.string(),
      changes: z.array(scriptChangeSchema),
    }),
  ),
  remove: z.array(
    z.object({
      repoId: idSchema,
      url: z.string(),
      diskUsageBytes: z.number().int().nonnegative().nullable(),
    }),
  ),
  /** Repositories it added and named again with nothing to change. */
  unchanged: z.number().int().nonnegative(),
  /**
   * Entries that will do nothing, each with why. Also an entry's fork backup
   * when it cannot be turned on (the repository is a fork, or not on GitHub):
   * the rest of that entry is still applied.
   */
  skipped: z.array(z.object({ ref: z.string(), reason: z.string() })),
  /** `remove` entries ignored because "Enable removing repos" is off. */
  removeIgnored: z.number().int().nonnegative(),
});
export type ScriptPlan = z.infer<typeof scriptPlanSchema>;

export const scriptRunTriggerSchema = z.enum(["schedule", "manual", "dry_run"]);
export type ScriptRunTrigger = z.infer<typeof scriptRunTriggerSchema>;

export const scriptRunSchema = z.object({
  /** Null for a check of code that was never saved: nothing is recorded. */
  id: idSchema.nullable(),
  trigger: scriptRunTriggerSchema,
  /** True when nothing was applied, whatever the plan says. */
  dryRun: z.boolean(),
  startedAt: epochMsSchema,
  finishedAt: epochMsSchema,
  outcome: z.enum(["success", "error"]),
  /** Why it failed: the script threw, timed out, or returned something invalid. */
  error: z.string().nullable(),
  /** Everything the script wrote with console.*. */
  logs: z.string(),
  logsTruncated: z.boolean(),
  /** Null when the run failed before there was an output to plan. */
  plan: scriptPlanSchema.nullable(),
  /** What a real run did. Null for a dry run and for a failed one. */
  applied: z
    .object({
      added: z.number().int().nonnegative(),
      updated: z.number().int().nonnegative(),
      removed: z.number().int().nonnegative(),
      failed: z.array(z.object({ ref: z.string(), reason: z.string() })),
    })
    .nullable(),
});
export type ScriptRun = z.infer<typeof scriptRunSchema>;

export const scriptRunListResponseSchema = z.object({ rows: z.array(scriptRunSchema) });
export type ScriptRunListResponse = z.infer<typeof scriptRunListResponseSchema>;

/** Check code without saving it. `scriptId` checks it as that script (its repos, its switch). */
export const scriptCheckRequestSchema = z.strictObject({
  code: scriptCodeSchema,
  scriptId: idSchema.optional(),
  removeEnabled: z.boolean().optional(),
});
export type ScriptCheckRequest = z.infer<typeof scriptCheckRequestSchema>;

/** The type check, and the dry run that follows when it is clean. */
export const scriptCheckSchema = z.object({
  diagnostics: z.array(scriptDiagnosticSchema),
  run: scriptRunSchema.nullable(),
});
export type ScriptCheck = z.infer<typeof scriptCheckSchema>;

/**
 * A save answers with the script and its check. `check` is null when the
 * edit changed nothing a dry run depends on (a rename, the interval).
 */
export const scriptSaveResponseSchema = z.object({
  script: scriptSchema,
  check: scriptCheckSchema.nullable(),
});
export type ScriptSaveResponse = z.infer<typeof scriptSaveResponseSchema>;

export const runScriptRequestSchema = z.strictObject({
  dryRun: z.boolean().default(false),
});
export type RunScriptRequest = z.infer<typeof runScriptRequestSchema>;

/** The editor's reference material. */
export const scriptReferenceSchema = z.object({
  types: z.string(),
  template: z.string(),
  timeoutSeconds: z.number().int().positive(),
  /** The Node version a script runs on: the server's own, e.g. "26.5.0". */
  nodeVersion: z.string(),
  /** The heap ceiling of a run, in MB. */
  memoryMb: z.number().int().positive(),
});
export type ScriptReference = z.infer<typeof scriptReferenceSchema>;
