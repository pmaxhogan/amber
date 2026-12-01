import type { Logger } from "pino";
import type { ScriptService } from "./service.ts";

/**
 * Custom scripts run on their own tick, not on the account sync timer's: that
 * timer refuses to start a pass while one is in flight, so a script that
 * takes its full minute would hold up every account sync behind it.
 */

/** How often to look for a due script. The rows decide what is due. */
export const SCRIPT_TICK_MS = 60_000;

export interface ScriptTimer {
  /** Runs one pass. Exported so the tests can drive it. */
  tick(): Promise<void>;
  stop(): void;
}

export function startScriptTimer(options: {
  scripts: Pick<ScriptService, "runDue">;
  log: Logger;
  intervalMs?: number;
}): ScriptTimer {
  const log = options.log.child({ mod: "scripts" });
  // A pass can outlast the interval; a second one would run the same scripts.
  let inFlight = false;

  const tick = async (): Promise<void> => {
    if (inFlight) {
      return;
    }
    inFlight = true;
    try {
      await options.scripts.runDue();
    } catch (error) {
      // One bad pass must never take the process down; the next tick retries.
      log.error({ err: error }, "custom script tick failed");
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, options.intervalMs ?? SCRIPT_TICK_MS);
  timer.unref?.();

  return {
    tick,
    stop: () => {
      clearInterval(timer);
    },
  };
}
