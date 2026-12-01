import { spawn, type ChildProcess } from "node:child_process";

/**
 * Runs one custom script in a throwaway Node process. See "Custom scripts" in
 * docs/ARCHITECTURE.md for what this is and is not.
 *
 * The child is this same Node binary under its permission model
 * (`--permission`): no filesystem, no child processes, no workers, no native
 * addons, no WASI, no inspector. The network is the one thing it is given.
 * Nothing is read from disk to start it: the runner below is passed with
 * `--eval` and the script itself arrives on stdin with its two arguments, so
 * the child needs no read grant at all, not even for its own entry file.
 *
 * The environment is NOT inherited. A script with the network and
 * AMBER_SECRET_KEY or CF_API_TOKEN in `process.env` could post them anywhere,
 * so the child gets an empty environment (plus the one variable Windows needs
 * to open a socket).
 *
 * This is a seatbelt for code the admin wrote, not a boundary against a
 * hostile author: Node documents its permission model as exactly that. The
 * admin already controls the machine.
 */

/** A script that runs longer than this is killed. */
export const SCRIPT_TIMEOUT_MS = 60_000;
/** The returned object, as JSON. A list of every repository on a large instance fits many times over. */
export const SCRIPT_MAX_RESULT_BYTES = 8 * 1024 * 1024;
/** What console.* may write before the rest is dropped. */
export const SCRIPT_MAX_LOG_BYTES = 256 * 1024;
/** V8 old-space ceiling of the child, in MiB. */
export const SCRIPT_MAX_HEAP_MB = 256;

/**
 * The child's whole program. Plain JavaScript on purpose: it is handed to
 * `node --eval`, which never sees the TypeScript build.
 *
 * - console.* goes to stderr, so stdout carries exactly one line: the result.
 * - The script is imported from a data: URL, which is how it loads without a
 *   file. Its default export is called with the two arguments.
 * - process.exit at the end, so a script that left a timer or a socket open
 *   still finishes. Both streams are flushed first: where a pipe is written
 *   asynchronously, exiting with console output still queued loses it.
 */
export const RUNNER_SOURCE = `
import { format } from "node:util";
const write = (stream, text) => new Promise((done) => stream.write(text, () => done()));
for (const level of ["log", "info", "warn", "error", "debug", "trace"]) {
  console[level] = (...args) => { process.stderr.write(format(...args) + "\\n"); };
}
const finish = async (message) => {
  await write(process.stderr, "");
  await write(process.stdout, JSON.stringify(message) + "\\n");
  process.exit(0);
};
const describe = (error) =>
  error instanceof Error ? (error.stack ?? (error.name + ": " + error.message)) : String(error);
process.on("uncaughtException", (error) => { void finish({ ok: false, error: describe(error) }); });
process.on("unhandledRejection", (error) => { void finish({ ok: false, error: describe(error) }); });
let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
const input = JSON.parse(raw);
try {
  const url = "data:text/javascript;base64," + Buffer.from(input.code, "utf8").toString("base64");
  const mod = await import(url);
  if (typeof mod.default !== "function") {
    throw new TypeError("The script must export default a function.");
  }
  const result = await mod.default(input.mine, input.context);
  await finish({ ok: true, result: result === undefined ? null : result });
} catch (error) {
  await finish({ ok: false, error: describe(error) });
}
`;

export interface SandboxInput {
  code: string;
  mine: unknown;
  context: unknown;
}

export interface SandboxResult {
  ok: boolean;
  /** What the function returned (null for undefined). Only when ok. */
  result: unknown;
  /** Why it failed. Only when not ok. */
  error: string | null;
  /** Everything console.* wrote, capped. */
  logs: string;
  logsTruncated: boolean;
  durationMs: number;
}

export interface SandboxOptions {
  timeoutMs?: number;
  /** Aborting kills the child. */
  signal?: AbortSignal;
}

/** The seam the service runs scripts through. Tests replace it. */
export type ScriptSandbox = (
  input: SandboxInput,
  options?: SandboxOptions,
) => Promise<SandboxResult>;

/**
 * `--allow-net` only exists on Node 25 and later, where `--permission` also
 * closes the network. On Node 24 the permission model leaves the network
 * alone, and passing the unknown flag would refuse to start.
 */
export function sandboxArgs(
  allowedFlags: Pick<Set<string>, "has"> = process.allowedNodeEnvironmentFlags,
): string[] {
  return [
    "--permission",
    ...(allowedFlags.has("--allow-net") ? ["--allow-net"] : []),
    `--max-old-space-size=${String(SCRIPT_MAX_HEAP_MB)}`,
    "--no-warnings",
    "--input-type=module",
    "--eval",
    RUNNER_SOURCE,
  ];
}

/** Nothing of ours. SystemRoot is what lets Windows open a socket and resolve a name. */
export function sandboxEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (platform === "win32") {
    const root = env["SystemRoot"] ?? env["SYSTEMROOT"];
    if (root !== undefined) {
      out["SystemRoot"] = root;
    }
  }
  return out;
}

const live = new Set<ChildProcess>();

/** Shutdown and test hook: how many script children are still running. */
export function liveScriptProcessCount(): number {
  return live.size;
}

export function killLiveScriptProcesses(): void {
  for (const child of live) {
    child.kill("SIGKILL");
  }
}

function lastLine(text: string): string {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  return lines[lines.length - 1] ?? "";
}

/**
 * The real sandbox. Never rejects: a script that throws, hangs, floods its
 * output, exhausts its heap or returns something JSON cannot carry is a
 * failed result with the reason in `error`.
 */
export function createNodeSandbox(defaults: { cwd: string; timeoutMs?: number }): ScriptSandbox {
  return (input, options = {}) =>
    new Promise<SandboxResult>((resolve) => {
      const startedAt = Date.now();
      const timeoutMs = options.timeoutMs ?? defaults.timeoutMs ?? SCRIPT_TIMEOUT_MS;
      const child = spawn(process.execPath, sandboxArgs(), {
        cwd: defaults.cwd,
        env: sandboxEnv(),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      live.add(child);

      let stdout = "";
      let stdoutBytes = 0;
      let logs = "";
      let logBytes = 0;
      let logsTruncated = false;
      let killedFor: string | null = null;
      let settled = false;

      const kill = (reason: string): void => {
        killedFor ??= reason;
        child.kill("SIGKILL");
      };
      const timer = setTimeout(() => {
        kill(`The script ran longer than ${String(Math.round(timeoutMs / 1000))} seconds.`);
      }, timeoutMs);
      const onAbort = (): void => {
        kill("The run was cancelled.");
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted === true) {
        onAbort();
      }

      const settle = (
        result: Omit<SandboxResult, "logs" | "logsTruncated" | "durationMs">,
      ): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        live.delete(child);
        resolve({ ...result, logs, logsTruncated, durationMs: Date.now() - startedAt });
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdoutBytes += Buffer.byteLength(chunk);
        if (stdoutBytes > SCRIPT_MAX_RESULT_BYTES) {
          kill("The script returned more data than Amber accepts.");
          return;
        }
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (logsTruncated) {
          return;
        }
        const room = SCRIPT_MAX_LOG_BYTES - logBytes;
        const bytes = Buffer.byteLength(chunk);
        if (bytes <= room) {
          logs += chunk;
          logBytes += bytes;
          return;
        }
        logs += Buffer.from(chunk).subarray(0, room).toString("utf8");
        logBytes = SCRIPT_MAX_LOG_BYTES;
        logsTruncated = true;
      });

      child.on("error", (error) => {
        settle({
          ok: false,
          result: null,
          error: `The script could not be started: ${error.message}`,
        });
      });
      child.on("close", (code, signal) => {
        if (killedFor !== null) {
          settle({ ok: false, result: null, error: killedFor });
          return;
        }
        const line = lastLine(stdout);
        if (line !== "") {
          try {
            const message = JSON.parse(line) as { ok?: unknown; result?: unknown; error?: unknown };
            if (message.ok === true) {
              settle({ ok: true, result: message.result ?? null, error: null });
              return;
            }
            settle({
              ok: false,
              result: null,
              error: typeof message.error === "string" ? message.error : "The script failed.",
            });
            return;
          } catch {
            // Falls through: stdout was not the runner's one line.
          }
        }
        // No result line: the process died on its own (heap limit, a syntax
        // error node reports before the runner's own handlers exist).
        if (/heap out of memory|Allocation failed/i.test(logs)) {
          settle({
            ok: false,
            result: null,
            error: `The script ran out of memory (the limit is ${String(SCRIPT_MAX_HEAP_MB)} MB).`,
          });
          return;
        }
        settle({
          ok: false,
          result: null,
          error: `The script ended without a result (exit ${String(code ?? signal ?? "unknown")}).`,
        });
      });

      // The child may be gone before it has read everything (a kill); that is
      // reported by "close", not by a write error here.
      child.stdin.on("error", () => undefined);
      let payload: string;
      try {
        payload = JSON.stringify(input);
      } catch (error) {
        kill(`The script input could not be serialized: ${(error as Error).message}`);
        return;
      }
      child.stdin.end(payload);
    });
}
