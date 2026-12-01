import {
  scriptDiagnosticSchema,
  type ScriptDiagnostic,
  type ScriptPlan,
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

/** Replace the selection with two spaces, as the Tab key does in the editor. */
export function insertIndent(
  code: string,
  start: number,
  end: number,
): { code: string; caret: number } {
  return { code: `${code.slice(0, start)}  ${code.slice(end)}`, caret: start + 2 };
}
