import "./zodSetup.ts";
import { z } from "zod";
import { epochMsSchema, idSchema } from "./apiTypes.ts";

/**
 * Fork backup: the admin's per-repository switch to back up every fork of a
 * repository, recursively. Wire shapes of /api/repos/:id/fork-sync. See
 * "Fork backup" in docs/ARCHITECTURE.md.
 */

export const FORK_SYNC_INTERVAL_MINUTES_DEFAULT = 1440;
export const FORK_SYNC_INTERVAL_MINUTES_MAX = 525_600;
/** How many forks one root may add, unless the admin says otherwise. */
export const FORK_SYNC_MAX_FORKS_DEFAULT = 1000;
export const FORK_SYNC_MAX_FORKS_MAX = 100_000;

export const forkSyncSchema = z.object({
  /** The root: the repository whose forks are backed up. */
  repoId: idSchema,
  /** Runs on its schedule. Off: nothing runs, and the forks it added stay. */
  enabled: z.boolean(),
  intervalMinutes: z.number().int().positive(),
  /** The most forks the walk collects, and the most rows it may have added. */
  maxForks: z.number().int().positive(),
  nextRunAt: epochMsSchema.nullable(),
  lastRunAt: epochMsSchema.nullable(),
  /** Why the last run failed or stopped early, or null when it finished. */
  lastError: z.string().nullable(),
  /** Distinct forks the last run found, or null before the first run. */
  forksFound: z.number().int().nonnegative().nullable(),
  /** The last run stopped at maxForks with more of the tree unseen. */
  truncated: z.boolean(),
  /** How many repositories it added that still exist. */
  reposAdded: z.number().int().nonnegative(),
  createdAt: epochMsSchema,
  updatedAt: epochMsSchema,
});
export type ForkSync = z.infer<typeof forkSyncSchema>;

/**
 * Whether the switch may be turned on, from what Amber already knows (no
 * forge request). `fork`: the repository is itself a fork, so never.
 * `unknown`: not known yet; turning it on asks the forge first.
 * `unsupported`: the forge kind has no fork listing.
 */
export const forkSyncEligibilityStatusSchema = z.enum([
  "eligible",
  "fork",
  "unknown",
  "unsupported",
]);
export type ForkSyncEligibilityStatus = z.infer<typeof forkSyncEligibilityStatusSchema>;

export const forkSyncEligibilitySchema = z.object({
  status: forkSyncEligibilityStatusSchema,
  /** Why it is not plainly eligible, for the page to show. Null when eligible. */
  message: z.string().nullable(),
});
export type ForkSyncEligibility = z.infer<typeof forkSyncEligibilitySchema>;

export const forkSyncStateSchema = z.object({
  /** Null until the switch was set the first time. */
  forkSync: forkSyncSchema.nullable(),
  eligibility: forkSyncEligibilitySchema,
  /** A run is in flight right now. */
  running: z.boolean(),
});
export type ForkSyncState = z.infer<typeof forkSyncStateSchema>;

export const updateForkSyncSchema = z.strictObject({
  enabled: z.boolean().optional(),
  intervalMinutes: z.number().int().min(1).max(FORK_SYNC_INTERVAL_MINUTES_MAX).optional(),
  maxForks: z.number().int().min(1).max(FORK_SYNC_MAX_FORKS_MAX).optional(),
});
export type UpdateForkSync = z.infer<typeof updateForkSyncSchema>;

export const forkSyncRunResultSchema = z.object({
  state: forkSyncStateSchema,
  /** Distinct forks the walk found. */
  found: z.number().int().nonnegative(),
  /** New repositories this run created. */
  added: z.number().int().nonnegative(),
  /** Forks Amber already backed up because someone or something else added them: left alone. */
  alreadyBackedUp: z.number().int().nonnegative(),
  /** Forks found but not added because the root already added maxForks repositories. */
  overLimit: z.number().int().nonnegative(),
  truncated: z.boolean(),
  /** Why the run failed or stopped early; null when it finished. What it found is still added. */
  error: z.string().nullable(),
});
export type ForkSyncRunResult = z.infer<typeof forkSyncRunResultSchema>;
