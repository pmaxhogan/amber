import type { Logger } from "pino";
import type { ForkSyncService } from "./service.ts";

/**
 * Fork backup runs on its own tick, like custom scripts and for the same
 * reason: the account sync timer refuses to start a pass while one is in
 * flight, and walking a large fork tree can take minutes.
 */

/** How often to look for a due fork backup. The rows decide what is due. */
export const FORK_SYNC_TICK_MS = 60_000;

export interface ForkSyncTimer {
  /** Runs one pass. Exported so the tests can drive it. */
  tick(): Promise<void>;
  stop(): void;
}

export function startForkSyncTimer(options: {
  forkSyncs: Pick<ForkSyncService, "runDue">;
  log: Logger;
  intervalMs?: number;
}): ForkSyncTimer {
  const log = options.log.child({ mod: "forkSync" });
  // A pass can outlast the interval; a second one would walk the same trees.
  let inFlight = false;

  const tick = async (): Promise<void> => {
    if (inFlight) {
      return;
    }
    inFlight = true;
    try {
      await options.forkSyncs.runDue();
    } catch (error) {
      // One bad pass must never take the process down; the next tick retries.
      log.error({ err: error }, "fork backup tick failed");
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, options.intervalMs ?? FORK_SYNC_TICK_MS);
  timer.unref?.();

  return {
    tick,
    stop: () => {
      clearInterval(timer);
    },
  };
}
