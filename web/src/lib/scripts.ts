import {
  SCRIPT_MAX_ENTRIES,
  scriptDiagnosticSchema,
  type ScriptDiagnostic,
  type ScriptPlan,
  type ScriptReference,
  type ScriptRun,
  type ScriptRunTrigger,
} from "@amber/shared";
import { z } from "zod";
import { pluralize } from "./format.ts";

/** Display helpers for custom scripts. Pure, so the tests can assert on them. */

export const TRIGGER_LABELS: Record<ScriptRunTrigger, string> = {
  schedule: "scheduled",
  manual: "run now",
  dry_run: "dry run",
};

/**
 * A value a script set or a plan reports, as text. These are `unknown` on the
 * wire (a setting can be a string, a number, a boolean or null), so anything
 * that is not already a string is shown as JSON.
 */
export function formatScriptValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "unset";
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** One planned change as "field: from -> to". */
export function formatScriptChange(change: {
  field: string;
  from?: unknown;
  to?: unknown;
}): string {
  return `${change.field}: ${formatScriptValue(change.from)} -> ${formatScriptValue(change.to)}`;
}

/** True when a plan adds, updates and removes nothing. */
export function planChangesNothing(plan: ScriptPlan): boolean {
  return plan.add.length + plan.update.length + plan.remove.length === 0;
}

/** Why some `remove` entries did nothing, or "" when none were ignored. */
export function removeIgnoredNotice(count: number): string {
  if (count <= 0) return "";
  return count === 1
    ? "1 entry in remove was ignored because Enable removing repos is off."
    : `${count} entries in remove were ignored because Enable removing repos is off.`;
}

/** One line for a history row: what the run did, or what it would have done. */
export function runSummary(run: ScriptRun): string {
  if (run.applied !== null) {
    const { added, updated, removed, failed } = run.applied;
    const done = `${added} added, ${updated} updated, ${removed} removed`;
    return failed.length === 0 ? done : `${done}, ${failed.length} failed`;
  }
  if (run.plan !== null) {
    const { add, update, remove } = run.plan;
    return planChangesNothing(run.plan)
      ? "would change nothing"
      : `would add ${add.length}, update ${update.length}, remove ${remove.length}`;
  }
  return run.outcome === "error" ? "failed before it returned anything" : "no details kept";
}

/** "every 90 min", or "off" when it only runs by hand. */
export function scheduleLabel(script: { enabled: boolean; intervalMinutes: number }): string {
  return script.enabled ? `every ${script.intervalMinutes} min` : "off";
}

export function repoCountLabel(count: number): string {
  return pluralize(count, "repository", "repositories");
}

/**
 * The diagnostics a refused save carries in `details`, or an empty list when
 * the error is anything else. Parsed rather than cast: `details` is whatever
 * the server sent.
 */
export function diagnosticsFromError(cause: unknown): ScriptDiagnostic[] {
  if (typeof cause !== "object" || cause === null) return [];
  const { problem, details } = cause as { problem?: unknown; details?: unknown };
  if (problem !== "invalid" || typeof details !== "object" || details === null) return [];
  const parsed = z
    .array(scriptDiagnosticSchema)
    .safeParse((details as Record<string, unknown>)["diagnostics"]);
  return parsed.success ? parsed.data : [];
}

/** The index in `code` of a 1-based line and column, clamped to that line. */
export function caretOffset(code: string, line: number, column: number): number {
  const lines = code.split("\n");
  const row = Math.min(Math.max(line, 1), lines.length) - 1;
  let offset = 0;
  for (let i = 0; i < row; i += 1) {
    offset += (lines[i] ?? "").length + 1;
  }
  return offset + Math.min(Math.max(column, 1) - 1, (lines[row] ?? "").length);
}

/** What the editor knows about the script being written, when it is open. */
export interface AgentInstructionsDraft {
  /** The code in the editor. Left out of the prompt while it is the template. */
  code: string;
  removeEnabled: boolean;
}

/**
 * A self-contained brief for a coding agent that knows nothing about Amber:
 * what a script is, where and how it runs, the full type declarations, and
 * how its output is applied. It ends in a line of `===` so the admin can
 * paste it and write what they want the script to do underneath.
 */
export function agentInstructions(
  reference: ScriptReference,
  draft: AgentInstructionsDraft | null = null,
): string {
  const lines = [
    "You are writing a custom script for Amber. Read all of this before writing any code.",
    "",
    "## What Amber is",
    "",
    "Amber is a self-hosted git backup service. It keeps a list of git repositories (on GitHub,",
    "GitLab, Codeberg, Gitea/Forgejo and other forges), clones each one and keeps the copy in sync",
    "on a schedule. A custom script is the admin's own JavaScript that decides which repositories",
    "Amber backs up: for example every repository on an awesome list, whatever an API returns",
    "today, or a rule over what is already backed up.",
    "",
    "## What to deliver",
    "",
    "One self-contained JavaScript ES module (plain JavaScript, not TypeScript) whose default",
    "export is ONE function, sync or async. Amber calls it with two arguments and applies what it",
    "returns. Reply with the complete script in a single ```js code block, ready to paste into",
    "Amber's editor, then a few lines on what it does and anything the admin should check.",
    "",
    "```js",
    "/**",
    " * @param {AmberOwnedRepo[]} mine The repositories this script added, in full.",
    " * @param {AmberContext} context Every repository Amber backs up, and this run.",
    " * @returns {Promise<AmberResult>}",
    " */",
    "export default async function (mine, context) {",
    "  // ...",
    "  return { upsert: [/* urls */], remove: [/* urls or ids */] };",
    "}",
    "```",
    "",
    "## Where it runs",
    "",
    `- Node.js ${reference.nodeVersion}, on the Amber server, in a fresh child process per run.`,
    "- Under Node's permission model: the network is the ONLY thing it gets. No filesystem (read",
    "  or write), no child processes, no workers, no native addons.",
    "- No imports of any kind: no npm packages, no `node:` modules, no relative files, no URL",
    "  imports. Everything the script needs must be in the one file.",
    "- No environment: `process.env` is empty and Node globals (`process`, `Buffer`, `require`)",
    "  must not be used. There are no secrets or tokens available to the script; prefer public,",
    "  unauthenticated APIs. Any token written into the code is stored in Amber's database.",
    "- Available globals are the web worker set: `fetch`, `Request`, `Response`, `Headers`,",
    "  `URL`, `URLSearchParams`, `AbortController`, `AbortSignal.timeout`, `TextEncoder`,",
    "  `TextDecoder`, `crypto` (incl. `randomUUID` and `subtle`), `atob`, `btoa`,",
    "  `structuredClone`, timers (`setTimeout`, `setInterval`) and `console`.",
    "  There is no DOM: no `document`, no `DOMParser`. Parse HTML or Markdown with string methods",
    "  or regular expressions.",
    `- A run is killed after ${String(reference.timeoutSeconds)} seconds. The heap is capped at`,
    `  ${String(reference.memoryMb)} MB. Keep the number of requests small and paginate`,
    "  carefully (unauthenticated GitHub API calls are limited to 60 an hour per IP, for example).",
    "- `console.log` and friends are captured and shown in the run's history (capped at",
    "  256 KiB). Log what the script fetched and decided; it is the only way to debug a run.",
    "- A thrown error, a timeout or an invalid return value fails the run and changes nothing.",
    "",
    "## Type checking",
    "",
    "Every save is type checked by the TypeScript compiler in checkJs mode against the",
    "declarations below plus the `webworker` library, with `strictNullChecks` on and `strict`",
    "off (unannotated parameters are `any`). Any error refuses the save. Annotate with JSDoc as",
    "in the example above and guard every value that can be null. `await res.json()` is `any`:",
    "check its shape at runtime before trusting it, and check `res.ok` before reading it.",
    "",
    "## What it receives and returns",
    "",
    "These declarations are global; the script imports nothing to use them.",
    "",
    "```ts",
    reference.types.trimEnd(),
    "```",
    "",
    "## How the result is applied",
    "",
    "- `upsert` entries are a URL string or `{ url, paused?, settings? }`. A URL is anything",
    "  Amber's import page accepts for ONE repository, such as `https://github.com/owner/repo`",
    "  (a trailing `.git` is fine). Only http and https: SSH and git:// URLs are refused. A",
    "  whole user or organization (`https://github.com/owner`) is refused.",
    "- A URL Amber does not have yet is ADDED, and from then on belongs to this script.",
    "- A repository this script added is UPDATED only in the fields the entry names that differ",
    "  (`paused`, and `settings`, where `null` clears a setting back to the inherited value).",
    "  Omitted fields are left alone.",
    "- A repository anything else added (a person, an account sync, another script) is never",
    "  changed: the entry is reported as skipped. Naming a repository never takes it over.",
    "- `remove` entries are a URL or a repository id. Only repositories THIS script added can be",
    "  removed, and removal deletes the backup files too. It only happens while the script's",
    '  "Enable removing repos" switch is on; while it is off the remove list is ignored. A',
    "  repository listed in both `upsert` and `remove` is kept.",
    `- Each list may hold at most ${String(SCRIPT_MAX_ENTRIES)} entries. Unknown keys (a typo`,
    "  such as `upserts`) fail the run. Return nothing (or `{}`) to change nothing. The return",
    "  value must be plain JSON.",
    "- Make it idempotent: it runs on a schedule and returns the full desired state every time.",
    "  The usual pattern: build the wanted URL list, return it as `upsert`, and return",
    "  `mine.filter((repo) => !wanted.has(repo.url))` as `remove`. Compare against `repo.url`,",
    "  which is the canonical form `https://host/path` (lower-case host, no `.git`, no",
    "  trailing slash), so normalize the URLs you build the same way.",
    "- If the source looks wrong (an empty list, an error page, a failed fetch), THROW rather",
    "  than return an empty list, so the run fails and nothing is removed.",
    "- Every save runs a dry run, and the admin can dry run at any time: the code runs for real",
    "  (network included) but nothing returned is applied. `context.dryRun` tells the script.",
    "  Do not cause side effects elsewhere (POSTs, webhooks) when it is true.",
    "",
    "## The starting template Amber offers",
    "",
    "```js",
    reference.template.trimEnd(),
    "```",
  ];

  if (draft !== null) {
    lines.push(
      "",
      "## This script",
      "",
      `"Enable removing repos" is ${draft.removeEnabled ? "ON" : "OFF"} for this script.`,
    );
    const code = draft.code.trimEnd();
    if (code !== "" && code !== reference.template.trimEnd()) {
      lines.push("Its current code, to change rather than start over:", "", "```js", code, "```");
    }
  }

  lines.push(
    "",
    "## The task",
    "",
    "What the admin wants this script to do is written below the line.",
    "",
    "===",
    "",
  );
  return lines.join("\n");
}

/** Replace the selection with two spaces, as the Tab key does in the editor. */
export function insertIndent(
  code: string,
  start: number,
  end: number,
): { code: string; caret: number } {
  return { code: `${code.slice(0, start)}  ${code.slice(end)}`, caret: start + 2 };
}
