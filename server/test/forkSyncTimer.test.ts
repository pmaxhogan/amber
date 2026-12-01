import { describe, expect, it } from "vitest";
import { startForkSyncTimer } from "../src/forkSync/timer.ts";
import { createConsoleLogger } from "../src/logging.ts";

describe("startForkSyncTimer", () => {
  it("runs the due fork backups once per tick, never two passes at once, and survives a failure", async () => {
    let calls = 0;
    let release: () => void = () => undefined;
    const timer = startForkSyncTimer({
      log: createConsoleLogger("silent"),
      intervalMs: 60_000_000,
      forkSyncs: {
        runDue: async () => {
          calls += 1;
          if (calls === 1) {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          if (calls === 2) {
            throw new Error("boom");
          }
          return [];
        },
      },
    });
    try {
      const first = timer.tick();
      await timer.tick();
      expect(calls).toBe(1);
      release();
      await first;
      await expect(timer.tick()).resolves.toBeUndefined();
      await timer.tick();
      expect(calls).toBe(3);
    } finally {
      timer.stop();
    }
  });
});
