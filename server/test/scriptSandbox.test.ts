import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  createNodeSandbox,
  killLiveScriptProcesses,
  liveScriptProcessCount,
  sandboxArgs,
  sandboxEnv,
} from "../src/scripts/sandbox.ts";

/**
 * The real sandbox, with real child processes. Nothing here touches the
 * network: what is asserted is what a script is DENIED, and how every way of
 * failing comes back as a result instead of an exception.
 */

const run = createNodeSandbox({ cwd: tmpdir() });
const call = (code: string, options?: Parameters<typeof run>[1]) =>
  run({ code, mine: [{ id: 7 }], context: { now: 42 } }, options);

afterEach(() => {
  delete process.env["AMBER_SECRET_KEY"];
});

describe("the script sandbox", () => {
  it("calls the default export with both arguments and returns what it returns", async () => {
    const result = await call(
      `export default async (mine, context) => ({ upsert: ["a"], seen: [mine[0].id, context.now] });`,
    );
    expect(result).toMatchObject({
      ok: true,
      error: null,
      result: { upsert: ["a"], seen: [7, 42] },
    });
  });

  it("reports a function that returns nothing as null", async () => {
    expect(await call(`export default () => {};`)).toMatchObject({ ok: true, result: null });
  });

  it("captures console output apart from the result", async () => {
    const result = await call(
      `export default () => { console.log("hello", { a: 1 }); console.error("bad"); return { upsert: [] }; };`,
    );
    expect(result.ok).toBe(true);
    expect(result.result).toEqual({ upsert: [] });
    expect(result.logs).toContain("hello { a: 1 }");
    expect(result.logs).toContain("bad");
    expect(result.logsTruncated).toBe(false);
  });

  it("gives the script none of the server's environment", async () => {
    process.env["AMBER_SECRET_KEY"] = "do-not-leak";
    const result = await call(`export default () => ({ env: JSON.stringify(process.env) });`);
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result.result)).not.toContain("do-not-leak");
    expect(JSON.stringify(result.result)).not.toContain("AMBER_");
  });

  it("denies the filesystem", async () => {
    const result = await call(
      `import fs from "node:fs"; export default () => fs.readdirSync(${JSON.stringify(tmpdir())});`,
    );
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/restricted|ERR_ACCESS_DENIED/);
  });

  it("denies writing a file", async () => {
    const target = JSON.stringify(`${tmpdir()}/amber-sandbox-must-not-exist.txt`);
    const result = await call(
      `import fs from "node:fs"; export default () => { fs.writeFileSync(${target}, "x"); return 1; };`,
    );
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/restricted|ERR_ACCESS_DENIED/);
  });

  it("denies child processes and workers", async () => {
    const spawned = await call(
      `import cp from "node:child_process"; export default () => String(cp.execSync("node -v"));`,
    );
    expect(spawned.ok).toBe(false);
    expect(spawned.error).toMatch(/restricted|ERR_ACCESS_DENIED/);
    const worker = await call(
      `import { Worker } from "node:worker_threads"; export default () => { new Worker("1", { eval: true }); return 1; };`,
    );
    expect(worker.ok).toBe(false);
    expect(worker.error).toMatch(/restricted|ERR_ACCESS_DENIED/);
  });

  it("reports a thrown error with its message", async () => {
    const result = await call(`export default () => { throw new Error("boom"); };`);
    expect(result).toMatchObject({ ok: false, result: null });
    expect(result.error).toContain("boom");
  });

  it("reports a rejected promise", async () => {
    const result = await call(`export default async () => { throw new TypeError("later"); };`);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("later");
  });

  it("reports a syntax error and a missing default export", async () => {
    const syntax = await call(`export default ( => {`);
    expect(syntax.ok).toBe(false);
    expect(syntax.error).toContain("SyntaxError");
    const missing = await call(`export const x = 1;`);
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("must export default a function");
  });

  it("kills a script that never finishes", async () => {
    const result = await call(
      `export default () => new Promise(() => { setInterval(() => {}, 1000); });`,
      { timeoutMs: 1500 },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/ran longer than/);
    expect(liveScriptProcessCount()).toBe(0);
  });

  it("kills a script that blocks the event loop", async () => {
    const result = await call(`export default () => { for (;;) {} };`, { timeoutMs: 1500 });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/ran longer than/);
  });

  it("reports a script that exits by itself", async () => {
    const result = await call(`export default () => { process.exit(3); };`);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/without a result/);
  });

  it("caps console output and says so", async () => {
    const result = await call(
      `export default () => { for (let i = 0; i < 20000; i++) console.log("x".repeat(100)); return 1; };`,
    );
    expect(result.ok).toBe(true);
    expect(result.logsTruncated).toBe(true);
    expect(Buffer.byteLength(result.logs)).toBeLessThanOrEqual(256 * 1024);
  });

  it("stops when the caller aborts, and when everything is killed at shutdown", async () => {
    const controller = new AbortController();
    const pending = call(
      `export default () => new Promise(() => { setInterval(() => {}, 1000); });`,
      {
        signal: controller.signal,
      },
    );
    controller.abort();
    expect((await pending).error).toMatch(/cancelled/);

    const hung = call(`export default () => new Promise(() => { setInterval(() => {}, 1000); });`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(liveScriptProcessCount()).toBe(1);
    killLiveScriptProcesses();
    expect((await hung).ok).toBe(false);
    expect(liveScriptProcessCount()).toBe(0);
  });

  it("fails cleanly on input that cannot be serialized", async () => {
    const result = await run({ code: `export default () => 1;`, mine: 1n, context: {} });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/could not be serialized/);
  });
});

describe("sandbox arguments", () => {
  it("always turns the permission model on and never grants the filesystem", () => {
    const args = sandboxArgs();
    expect(args).toContain("--permission");
    expect(args.join(" ")).not.toMatch(/--allow-(fs|child|worker|addons|wasi|ffi|inspector)/);
  });

  it("passes --allow-net only where node knows the flag", () => {
    expect(sandboxArgs(new Set(["--allow-net"]))).toContain("--allow-net");
    expect(sandboxArgs(new Set<string>())).not.toContain("--allow-net");
  });

  it("builds an environment with nothing of the server's in it", () => {
    const env = {
      AMBER_SECRET_KEY: "k",
      CF_API_TOKEN: "t",
      PATH: "/bin",
      SystemRoot: "C:\\Windows",
    };
    expect(sandboxEnv(env, "linux")).toEqual({});
    expect(sandboxEnv(env, "win32")).toEqual({ SystemRoot: "C:\\Windows" });
    expect(sandboxEnv({ SYSTEMROOT: "C:\\W" }, "win32")).toEqual({ SystemRoot: "C:\\W" });
    expect(sandboxEnv({}, "win32")).toEqual({});
  });
});
