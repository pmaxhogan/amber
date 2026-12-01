import { ProviderError } from "../providers/http.ts";
import type { DiscoveredFork, DiscoveryContext } from "../providers/types.ts";

/**
 * The fork tree under one repository, breadth first: its direct forks, then
 * the forks of each of those, and so on. A forge lists direct forks only, so
 * every level costs one listing per fork that has forks of its own. A fork
 * whose listing entry says it has none is not asked, which is what keeps a
 * wide, shallow tree (the usual shape) down to a page or two.
 *
 * The order is deterministic (each listing oldest first, the queue first in
 * first out), so a walk that stops at the cap stops at the same forks every
 * run, and repeated runs do not creep further into the tree.
 */

export type ListForks = (context: DiscoveryContext, path: string) => AsyncIterable<DiscoveredFork>;

export interface ForkWalkOptions {
  listForks: ListForks;
  context: DiscoveryContext;
  rootPath: string;
  /** Stop once this many distinct forks were found. */
  maxForks: number;
  /**
   * Asked before every listing. False stops the walk there (the anonymous
   * allowance is spent, or the credential is cooling down); the reason it
   * returns is reported as the walk's `stopped`.
   */
  beforeListing?: () => { ok: true } | { ok: false; reason: string };
  /** Told how many entries each listing returned, so extra pages can be counted. */
  afterListing?: (entries: number) => void;
}

export interface ForkWalkResult {
  /** Every distinct fork found, in walk order. Never includes the root. */
  forks: DiscoveredFork[];
  /** The walk stopped at `maxForks` with at least one more fork in sight. */
  truncated: boolean;
  /** Why the walk stopped before the end of the tree, other than the cap. */
  stopped: string | null;
  /** The forge failure that stopped the walk, if one did. */
  error: unknown;
  /** Listings started. */
  listings: number;
  /** Forks whose own listing was refused (deleted or hidden since the parent listed it). */
  skipped: number;
}

/** GitHub (the only forge with a fork listing so far) compares paths without case. */
function keyOf(path: string): string {
  return path.toLowerCase();
}

/**
 * A fork that vanished or went private between its parent's listing and its
 * own answers 404 (or 401/403). That loses its subtree, not the whole walk.
 */
function isSubtreeOnly(cause: unknown): boolean {
  return cause instanceof ProviderError && (cause.kind === "not_found" || cause.kind === "auth");
}

export async function walkForks(options: ForkWalkOptions): Promise<ForkWalkResult> {
  const maxForks = Math.max(1, Math.trunc(options.maxForks));
  const result: ForkWalkResult = {
    forks: [],
    truncated: false,
    stopped: null,
    error: null,
    listings: 0,
    skipped: 0,
  };
  const seen = new Set<string>([keyOf(options.rootPath)]);
  const queue: string[] = [options.rootPath];

  walk: for (let index = 0; index < queue.length; index += 1) {
    const path = queue[index]!;
    const gate = options.beforeListing?.() ?? { ok: true };
    if (!gate.ok) {
      result.stopped = gate.reason;
      break;
    }
    result.listings += 1;
    let entries = 0;
    try {
      for await (const fork of options.listForks(options.context, path)) {
        entries += 1;
        const key = keyOf(fork.path);
        if (seen.has(key)) {
          continue;
        }
        if (result.forks.length >= maxForks) {
          // Breaking out of the for-await returns the generator, so no
          // further page of this listing is requested either.
          result.truncated = true;
          break walk;
        }
        seen.add(key);
        result.forks.push(fork);
        if (fork.forkCount !== 0) {
          queue.push(fork.path);
        }
      }
    } catch (cause) {
      if (path !== options.rootPath && isSubtreeOnly(cause)) {
        result.skipped += 1;
        continue;
      }
      result.error = cause;
      break;
    } finally {
      options.afterListing?.(entries);
    }
  }
  return result;
}
