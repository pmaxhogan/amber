import {
  FORK_SYNC_INTERVAL_MINUTES_DEFAULT,
  FORK_SYNC_MAX_FORKS_DEFAULT,
  type ForgeKind,
  type ForkSync,
  type ForkSyncEligibility,
  type ForkSyncRunResult,
  type ForkSyncState,
  type UpdateForkSync,
} from "@amber/shared";
import type { Logger } from "pino";
import type { Db } from "../db/db.ts";
import { ownedAccountId } from "../domain/credentials.ts";
import { conflict, DomainError, notFound } from "../domain/errors.ts";
import { effectiveIsPrivate } from "../domain/forges.ts";
import { buildSlug, generateShortId } from "../domain/repos.ts";
import { getAdminUser } from "../domain/users.ts";
import type { EventBus } from "../events.ts";
import { buildBaseUrl, providerForKind, resolveToken } from "../providers/discovery.ts";
import {
  chargeAnonymousLookups,
  coolDownLookups,
  lookupsCooledUntil,
  processLookupLimits,
  spendAnonymous,
  STARS_ANONYMOUS_RESERVE,
  type AnonymousBudget,
} from "../providers/forks.ts";
import { ProviderError } from "../providers/http.ts";
import type {
  AccountSyncProvider,
  DiscoveredFork,
  DiscoveryContext,
  ProviderFetch,
} from "../providers/types.ts";
import type { HostResolver, PinnedFetch } from "../security/egress.ts";
import { decryptSecret as domainDecryptSecret } from "../security/secrets.ts";
import { walkForks, type ListForks } from "./walk.ts";

/**
 * Fork backup (docs/ARCHITECTURE.md "Fork backup"): the admin's switch on one
 * repository, the ROOT, that backs up every fork of it and the forks of
 * those, as far down as the forge lists them. Admin only and not delegable:
 * a run can add thousands of repositories, all owned by the admin.
 *
 * - The root must not itself be a fork. That is checked when the switch is
 *   turned on (asking the forge when Amber does not know yet) and again at
 *   every run, and a path change turns the switch off (domain/repos.ts).
 * - Forks are listed with the ADMIN's own credential on that forge, never the
 *   root owner's: the forks become the admin's, and no user's token works for
 *   anyone else. Anonymous when the admin has no account there.
 * - The listing honours the process-wide lookup limits (providers/forks.ts):
 *   a cooling credential is not used, a rate limit cools it, and anonymous
 *   listings spend the shared hourly allowance while leaving
 *   STARS_ANONYMOUS_RESERVE of it to the visibility pass and the first-clone
 *   gate.
 * - A fork Amber does not have is created, owned by the admin, with what the
 *   listing proved written down (its parent, visibility, default branch), and
 *   `repos.fork_sync_id` set: the only place a repository becomes the root's.
 *   A fork Amber already has, whoever added it, is left exactly as it is.
 * - Nothing is ever removed. A fork that drops out of the listing was deleted
 *   or hidden upstream, which is what the backup is for.
 */

const MINUTE_MS = 60_000;
/** A failed run is retried after at most this long, whatever its interval. */
export const FORK_SYNC_FAILED_RETRY_MINUTES = 60;
/** New forks' first syncs are spread over at most this window. */
const STAGGER_WINDOW_MS = 5 * MINUTE_MS;
const STAGGER_STEP_MAX_MS = 2_000;
const SHORT_ID_ATTEMPTS = 5;
/** GitHub's page size for the fork listing (providers/github.ts PER_PAGE). */
const LISTING_PAGE_SIZE = 100;

export interface ForkSyncServiceDeps {
  db: Db;
  log: Logger;
  events: Pick<EventBus, "publish">;
  /** config.secretKey, for an admin account with a stored credential. */
  secretKey: Buffer | null;
  now?: () => number;
  random?: () => number;
  providerFor?: (kind: ForgeKind) => AccountSyncProvider | undefined;
  /** Passed through to the provider, so tests can supply a stub fetch. */
  fetch?: ProviderFetch;
  resolveHost?: HostResolver;
  pinnedFetch?: PinnedFetch;
  decryptSecret?: (key: Buffer, blob: Buffer) => string;
  /** Defaults to the process-wide limits the other lookups share. */
  limits?: { cooldowns: Map<string, number>; anonymousBudget: Map<number, AnonymousBudget> };
}

export interface ForkSyncService {
  state(repoId: number): ForkSyncState;
  /** Create or change the root's settings. Turning it on checks the root is not a fork. */
  update(repoId: number, patch: UpdateForkSync): Promise<ForkSyncState>;
  /** One run now, whether or not the switch is on. A second at once is a 409. */
  run(repoId: number): Promise<ForkSyncRunResult>;
  /** Runs every enabled root whose time has come, one after another. */
  runDue(): Promise<ForkSyncRunResult[]>;
  /** Whether a forge kind can list forks at all. */
  supports(kind: ForgeKind): boolean;
}

interface ForkSyncRow {
  id: number;
  repo_id: number;
  enabled: number;
  interval_minutes: number;
  max_forks: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_error: string | null;
  forks_found: number | null;
  truncated: number;
  created_at: number;
  updated_at: number;
  repos_added: number;
}

interface RootRow {
  id: number;
  path: string;
  forge_id: number;
  owner_user_id: number;
  fork_known: number;
  fork_parent: string | null;
  kind: ForgeKind;
  protocol: string;
  host: string;
  port: number | null;
  allow_private_network: number;
}

const FORK_SYNC_SQL = `SELECT fork_syncs.*,
    (SELECT COUNT(*) FROM repos WHERE repos.fork_sync_id = fork_syncs.id) AS repos_added
  FROM fork_syncs`;

function toForkSync(row: ForkSyncRow): ForkSync {
  return {
    repoId: row.repo_id,
    enabled: row.enabled === 1,
    intervalMinutes: row.interval_minutes,
    maxForks: row.max_forks,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastError: row.last_error,
    forksFound: row.forks_found,
    truncated: row.truncated === 1,
    reposAdded: row.repos_added,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const UNSUPPORTED_MESSAGE = "Backing up forks is GitHub-only for now.";

function forkMessage(parent: string): string {
  return `This repository is a fork of ${parent}, so its forks cannot be backed up from here. Turn this on for the repository it was forked from.`;
}

/** What the stored knowledge says, without asking the forge. */
function eligibilityOf(
  root: RootRow,
  provider: AccountSyncProvider | undefined,
): ForkSyncEligibility {
  if (provider?.listForks === undefined) {
    return { status: "unsupported", message: UNSUPPORTED_MESSAGE };
  }
  if (root.fork_known === 1 && root.fork_parent !== null) {
    return { status: "fork", message: forkMessage(root.fork_parent) };
  }
  if (root.fork_known !== 1) {
    return {
      status: "unknown",
      message:
        "Amber does not know yet whether this repository is a fork. It asks the forge when this is turned on.",
    };
  }
  return { status: "eligible", message: null };
}

function describeError(cause: unknown): string {
  if (cause instanceof ProviderError) {
    return cause.retryAfterMs === null
      ? cause.message
      : `${cause.message}. Retry after ${String(Math.ceil(cause.retryAfterMs / 1000))}s`;
  }
  return cause instanceof Error ? cause.message : String(cause);
}

function isShortIdCollision(cause: unknown): boolean {
  return cause instanceof Error && /short_id|slug/.test(cause.message);
}

export function createForkSyncService(deps: ForkSyncServiceDeps): ForkSyncService {
  const { db, events } = deps;
  const log = deps.log.child({ mod: "forkSync" });
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const providerFor = deps.providerFor ?? providerForKind;
  const decrypt = deps.decryptSecret ?? domainDecryptSecret;
  const limits = deps.limits ?? processLookupLimits;
  /** One run per root at a time: two would race to create the same forks. */
  const running = new Set<number>();

  const findRow = (repoId: number): ForkSyncRow | undefined =>
    db.get<ForkSyncRow>(`${FORK_SYNC_SQL} WHERE fork_syncs.repo_id = ?`, repoId);

  const findRoot = (repoId: number): RootRow | undefined =>
    db.get<RootRow>(
      `SELECT r.id, r.path, r.forge_id, r.owner_user_id, r.fork_known, r.fork_parent,
              f.kind, f.protocol, f.host, f.port, f.allow_private_network
         FROM repos r JOIN forges f ON f.id = r.forge_id
        WHERE r.id = ?`,
      repoId,
    );

  const requireRoot = (repoId: number): RootRow => {
    const root = findRoot(repoId);
    if (root === undefined) {
      throw notFound("Repository", repoId);
    }
    return root;
  };

  const state = (repoId: number): ForkSyncState => {
    const root = requireRoot(repoId);
    const row = findRow(repoId);
    return {
      forkSync: row === undefined ? null : toForkSync(row),
      eligibility: eligibilityOf(root, providerFor(root.kind)),
      running: running.has(repoId),
    };
  };

  /** The admin's own credential on the root's forge, or anonymous. */
  const adminContext = (root: RootRow): { context: DiscoveryContext; accountId: number | null } => {
    const admin = getAdminUser(db);
    const accountId = ownedAccountId(db, admin.id, root.forge_id, null);
    const account =
      accountId === null
        ? undefined
        : db.get<{ id: number; username: string; secret_enc: Uint8Array | null }>(
            "SELECT id, username, secret_enc FROM accounts WHERE id = ? AND forge_id = ?",
            accountId,
            root.forge_id,
          );
    const token =
      account === undefined ? null : resolveToken(account, deps.secretKey ?? null, decrypt);
    return {
      // An account without a stored secret is anonymous, for the budget too.
      accountId: token === null ? null : (account?.id ?? null),
      context: {
        baseUrl: buildBaseUrl(root),
        username: account?.username ?? "",
        token,
        visibility: "all",
        fetch: deps.fetch,
        restricted: root.allow_private_network !== 1,
        resolveHost: deps.resolveHost,
        pinnedFetch: deps.pinnedFetch,
      },
    };
  };

  /** May one more request go out on this forge with this credential right now? */
  const mayAsk = (
    root: RootRow,
    accountId: number | null,
    token: string | null,
  ): { ok: true } | { ok: false; reason: string } => {
    const at = now();
    const until = lookupsCooledUntil(limits.cooldowns, root.forge_id, accountId, at);
    if (until !== null) {
      return {
        ok: false,
        reason: `The forge rate limited Amber, so it is left alone until ${new Date(until).toISOString()}.`,
      };
    }
    if (
      token === null &&
      !spendAnonymous(limits.anonymousBudget, root.forge_id, at, STARS_ANONYMOUS_RESERVE)
    ) {
      return {
        ok: false,
        reason:
          "This hour's allowance of anonymous requests to the forge is spent. Add an account on " +
          "this forge for the admin to list larger fork trees.",
      };
    }
    return { ok: true };
  };

  /**
   * Write down the forge's answer about the root. "Not a fork" always (it
   * reveals nothing); a parent only on the admin's own repository, since it
   * was learned with the admin's token. Guarded on the path that was asked.
   */
  const recordRootFork = (root: RootRow, parent: string | null): void => {
    if (parent !== null && root.owner_user_id !== getAdminUser(db).id) {
      return;
    }
    const written = db.run(
      "UPDATE repos SET fork_parent = ?, fork_known = 1, fork_checked_at = ? WHERE id = ? AND path = ?",
      parent,
      now(),
      root.id,
      root.path,
    );
    if (written.changes > 0) {
      events.publish("repo.updated", { repoId: root.id });
    }
  };

  /**
   * Refuse unless the root is known not to be a fork. Asks the forge when the
   * stored answer is "unknown"; a forge that cannot answer right now refuses.
   */
  const assertRootNotFork = async (root: RootRow): Promise<void> => {
    const provider = providerFor(root.kind);
    const eligibility = eligibilityOf(root, provider);
    if (eligibility.status === "unsupported") {
      throw new DomainError("unsupported", UNSUPPORTED_MESSAGE);
    }
    if (eligibility.status === "fork") {
      throw conflict(eligibility.message ?? forkMessage(root.fork_parent ?? ""), {
        reason: "repo_is_fork",
      });
    }
    if (eligibility.status === "eligible") {
      return;
    }
    const unknown = (): DomainError =>
      conflict(
        "Amber could not confirm with the forge that this repository is not a fork. Try again later.",
        { reason: "fork_status_unknown" },
      );
    if (provider?.getRepoInfo === undefined) {
      throw unknown();
    }
    const { context, accountId } = adminContext(root);
    if (!mayAsk(root, accountId, context.token).ok) {
      throw unknown();
    }
    const info = await provider.getRepoInfo(context, root.path);
    if (info.fork.status === "unknown") {
      if (info.fork.rateLimited) {
        coolDownLookups(limits.cooldowns, root.forge_id, accountId, now());
      }
      throw unknown();
    }
    if (info.fork.status === "fork") {
      recordRootFork(root, info.fork.parent);
      throw conflict(forkMessage(info.fork.parent), { reason: "repo_is_fork" });
    }
    recordRootFork(root, null);
  };

  const update = async (repoId: number, patch: UpdateForkSync): Promise<ForkSyncState> => {
    const root = requireRoot(repoId);
    const existing = findRow(repoId);
    const turningOn = patch.enabled === true && (existing === undefined || existing.enabled === 0);
    if (turningOn) {
      await assertRootNotFork(root);
    }
    const at = now();
    db.tx(() => {
      // Re-read inside the write: the root may have gone during the forge check.
      requireRoot(repoId);
      if (findRow(repoId) === undefined) {
        db.run(
          `INSERT INTO fork_syncs (repo_id, interval_minutes, max_forks, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
          repoId,
          patch.intervalMinutes ?? FORK_SYNC_INTERVAL_MINUTES_DEFAULT,
          patch.maxForks ?? FORK_SYNC_MAX_FORKS_DEFAULT,
          at,
          at,
        );
      }
      const sets: string[] = ["updated_at = ?"];
      const params: (number | string | null)[] = [at];
      if (patch.intervalMinutes !== undefined) {
        sets.push("interval_minutes = ?");
        params.push(patch.intervalMinutes);
      }
      if (patch.maxForks !== undefined) {
        sets.push("max_forks = ?");
        params.push(patch.maxForks);
      }
      if (turningOn) {
        // Due at once, so the first run follows the switch.
        sets.push("enabled = 1", "next_run_at = ?", "last_error = NULL");
        params.push(at);
      } else if (patch.enabled === false) {
        sets.push("enabled = 0", "next_run_at = NULL");
      }
      db.run(`UPDATE fork_syncs SET ${sets.join(", ")} WHERE repo_id = ?`, ...params, repoId);
    });
    if (turningOn) {
      log.info({ repoId, path: root.path }, "fork backup turned on");
    } else if (patch.enabled === false && existing?.enabled === 1) {
      log.info({ repoId, path: root.path }, "fork backup turned off, the forks it added stay");
    }
    return state(repoId);
  };

  interface ApplyOutcome {
    added: number;
    alreadyBackedUp: number;
    overLimit: number;
  }

  /** Create the forks Amber does not have; refresh the ones this root added. */
  const apply = (
    syncId: number,
    root: RootRow,
    maxForks: number,
    forks: readonly DiscoveredFork[],
  ): ApplyOutcome & { createdIds: number[] } => {
    const outcome = { added: 0, alreadyBackedUp: 0, overLimit: 0, createdIds: [] as number[] };
    const at = now();
    const unrestricted = root.allow_private_network === 1;
    const adminId = getAdminUser(db).id;
    db.tx(() => {
      // Deleted while the walk ran (the root went, and the row with it):
      // there is nothing left for a fork to belong to.
      const live = db.get<{ id: number }>("SELECT id FROM fork_syncs WHERE id = ?", syncId);
      if (live === undefined) {
        return;
      }
      let owned =
        db.get<{ n: number }>("SELECT COUNT(*) AS n FROM repos WHERE fork_sync_id = ?", syncId)
          ?.n ?? 0;
      // Every repository on the forge, keyed without case: GitHub paths are
      // case-insensitive, so "Foo/bar" listed is the "foo/bar" already here.
      // One read rather than one per fork, for a tree of thousands.
      const known = new Map<string, { id: number; fork_sync_id: number | null; path: string }>();
      for (const repo of db.all<{ id: number; fork_sync_id: number | null; path: string }>(
        "SELECT id, fork_sync_id, path FROM repos WHERE forge_id = ?",
        root.forge_id,
      )) {
        known.set(repo.path.toLowerCase(), repo);
      }
      const freshCount = forks.filter((fork) => !known.has(fork.path.toLowerCase())).length;
      const step =
        freshCount === 0 ? 0 : Math.min(STAGGER_STEP_MAX_MS, STAGGER_WINDOW_MS / freshCount);
      let index = 0;
      for (const fork of forks) {
        const isPrivate = effectiveIsPrivate(fork.isPrivate, unrestricted);
        const found = known.get(fork.path.toLowerCase());
        if (found !== undefined) {
          if (found.fork_sync_id !== syncId) {
            // Someone or something else added it: never relabel or touch it.
            outcome.alreadyBackedUp += 1;
            continue;
          }
          db.run(
            `UPDATE repos SET last_seen_at = ?, is_private = ?, visibility_checked_at = ?, updated_at = ?
              WHERE id = ? AND path = ?`,
            at,
            isPrivate ? 1 : 0,
            at,
            at,
            found.id,
            found.path,
          );
          continue;
        }
        if (owned >= maxForks) {
          outcome.overLimit += 1;
          continue;
        }
        const id = insertFork(db, {
          forgeId: root.forge_id,
          syncId,
          ownerUserId: adminId,
          fork,
          isPrivate,
          now: at,
          nextSyncAt: at + Math.round(step * index),
        });
        index += 1;
        owned += 1;
        outcome.added += 1;
        outcome.createdIds.push(id);
      }
    });
    return outcome;
  };

  const finish = (
    row: ForkSyncRow,
    result: { error: string | null; forksFound: number | null; truncated: boolean },
  ): void => {
    const at = now();
    const minutes =
      result.error === null
        ? row.interval_minutes
        : Math.min(row.interval_minutes, FORK_SYNC_FAILED_RETRY_MINUTES);
    const nextRunAt = at + Math.round(minutes * MINUTE_MS * (0.9 + random() * 0.2));
    db.run(
      `UPDATE fork_syncs
          SET last_run_at = ?, next_run_at = CASE WHEN enabled = 1 THEN ? ELSE NULL END,
              last_error = ?, forks_found = COALESCE(?, forks_found), truncated = ?, updated_at = ?
        WHERE id = ?`,
      at,
      nextRunAt,
      result.error,
      result.forksFound,
      result.truncated ? 1 : 0,
      at,
      row.id,
    );
  };

  const runRow = async (row: ForkSyncRow): Promise<ForkSyncRunResult> => {
    const repoId = row.repo_id;
    running.add(repoId);
    const startedAt = now();
    const counts = { found: 0, added: 0, alreadyBackedUp: 0, overLimit: 0, truncated: false };
    let error: string | null = null;
    let forksFound: number | null = null;
    try {
      const root = requireRoot(repoId);
      if (root.fork_known === 1 && root.fork_parent !== null) {
        // Learned since it was turned on: never walk a fork's network from here.
        db.run(
          "UPDATE fork_syncs SET enabled = 0, next_run_at = NULL, updated_at = ? WHERE id = ?",
          now(),
          row.id,
        );
        throw new Error(`${forkMessage(root.fork_parent)} It was turned off.`);
      }
      await assertRootNotFork(root);
      const provider = providerFor(root.kind);
      if (provider?.listForks === undefined) {
        throw new Error(UNSUPPORTED_MESSAGE);
      }
      const listForks: ListForks = (context, path) => provider.listForks!(context, path);
      const { context, accountId } = adminContext(root);
      const walk = await walkForks({
        listForks,
        context,
        rootPath: root.path,
        maxForks: row.max_forks,
        beforeListing: () => mayAsk(root, accountId, context.token),
        afterListing: (entries) => {
          if (context.token === null) {
            // The first page was spent before the listing; the rest are charged now.
            const pages = Math.max(1, Math.ceil(entries / LISTING_PAGE_SIZE));
            chargeAnonymousLookups(limits.anonymousBudget, root.forge_id, now(), pages - 1);
          }
        },
      });
      if (walk.error instanceof ProviderError && walk.error.kind === "rate_limited") {
        coolDownLookups(limits.cooldowns, root.forge_id, accountId, now());
      }
      counts.found = walk.forks.length;
      counts.truncated = walk.truncated;
      // A walk that stopped part way still found real forks: keep them.
      const applied = apply(row.id, root, row.max_forks, walk.forks);
      counts.added = applied.added;
      counts.alreadyBackedUp = applied.alreadyBackedUp;
      counts.overLimit = applied.overLimit;
      for (const id of applied.createdIds) {
        events.publish("repo.created", { repoId: id });
      }
      if (walk.error !== null) {
        error = `Stopped after finding ${String(walk.forks.length)} forks: ${describeError(walk.error)}`;
      } else if (walk.stopped !== null) {
        error = `Stopped after finding ${String(walk.forks.length)} forks. ${walk.stopped}`;
      }
      // What this run found, even when it stopped early: lastError says so.
      forksFound = walk.forks.length;
      log.info(
        {
          repoId,
          path: root.path,
          found: counts.found,
          added: counts.added,
          alreadyBackedUp: counts.alreadyBackedUp,
          overLimit: counts.overLimit,
          truncated: counts.truncated,
          listings: walk.listings,
          skipped: walk.skipped,
          durationMs: now() - startedAt,
          ...(error === null ? {} : { err: error }),
        },
        error === null ? "fork backup run finished" : "fork backup run stopped early",
      );
    } catch (cause) {
      error = describeError(cause);
      log.warn({ repoId, err: error }, "fork backup run failed");
    } finally {
      running.delete(repoId);
    }
    if (findRow(repoId) !== undefined) {
      finish(row, { error, forksFound, truncated: counts.truncated });
    }
    return {
      state: state(repoId),
      ...counts,
      error,
    };
  };

  const run = async (repoId: number): Promise<ForkSyncRunResult> => {
    requireRoot(repoId);
    const row = findRow(repoId);
    if (row === undefined) {
      throw notFound("Fork backup", repoId);
    }
    if (running.has(repoId)) {
      throw conflict("The forks of this repository are already being backed up.");
    }
    return runRow(row);
  };

  const runDue = async (): Promise<ForkSyncRunResult[]> => {
    const due = db.all<ForkSyncRow>(
      `${FORK_SYNC_SQL}
        WHERE fork_syncs.enabled = 1
          AND (fork_syncs.next_run_at IS NULL OR fork_syncs.next_run_at <= ?)
        ORDER BY fork_syncs.next_run_at IS NULL DESC, fork_syncs.next_run_at, fork_syncs.id`,
      now(),
    );
    const results: ForkSyncRunResult[] = [];
    for (const row of due) {
      if (running.has(row.repo_id)) {
        continue;
      }
      // Re-read: an earlier run in this pass may have changed it.
      const fresh = findRow(row.repo_id);
      if (fresh === undefined || fresh.enabled !== 1) {
        continue;
      }
      try {
        results.push(await runRow(fresh));
      } catch (cause) {
        // The root was deleted under the run; the rest of the pass goes on.
        log.warn({ repoId: row.repo_id, err: describeError(cause) }, "fork backup run failed");
      }
    }
    return results;
  };

  const supports = (kind: ForgeKind): boolean => providerFor(kind)?.listForks !== undefined;

  return { state, update, run, runDue, supports };
}

interface InsertForkArgs {
  forgeId: number;
  syncId: number;
  ownerUserId: number;
  fork: DiscoveredFork;
  isPrivate: boolean;
  now: number;
  nextSyncAt: number;
}

/**
 * One new repository for a fork. What the listing proved is written down
 * with it, so the background fork and visibility pass has nothing to ask
 * about it: a tree of new rows must not take over that pass for hours.
 * `origin` stays 'manual' (as for scripts): 'account_sync' would make the row
 * eligible for a starred sync's auto-removal if one ever linked it.
 */
function insertFork(db: Db, args: InsertForkArgs): number {
  const displayName = args.fork.path.slice(args.fork.path.lastIndexOf("/") + 1);
  let lastError: unknown;
  for (let attempt = 0; attempt < SHORT_ID_ATTEMPTS; attempt += 1) {
    const shortId = generateShortId();
    try {
      return db.run(
        `INSERT INTO repos (
           forge_id, path, display_name, slug, short_id, origin, state, next_sync_at,
           consecutive_failures, default_branch, last_seen_at, owner_user_id, is_private,
           visibility_checked_at, fork_parent, fork_known, fork_checked_at, fork_sync_id,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'manual', 'active', ?, 0, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        args.forgeId,
        args.fork.path,
        displayName,
        buildSlug(args.fork.path, shortId),
        shortId,
        args.nextSyncAt,
        args.fork.defaultBranch,
        args.now,
        args.ownerUserId,
        args.isPrivate ? 1 : 0,
        args.now,
        args.fork.forkParent,
        args.now,
        args.syncId,
        args.now,
        args.now,
      ).lastInsertRowid;
    } catch (cause) {
      lastError = cause;
      if (!isShortIdCollision(cause)) {
        throw cause;
      }
    }
  }
  throw new Error(`Could not allocate a unique short id for ${args.fork.path}`, {
    cause: lastError,
  });
}
