import { describe, expect, it } from "vitest";
import { ApiClientError } from "../src/api/client.ts";
import {
  caretOffset,
  diagnosticsFromError,
  formatScriptChange,
  formatScriptValue,
  insertIndent,
  planChangesNothing,
  removeIgnoredNotice,
  repoCountLabel,
  runSummary,
  scheduleLabel,
} from "../src/lib/scripts.ts";
import { makeScriptPlan, makeScriptRun } from "./helpers/stubApi.ts";

describe("formatScriptValue", () => {
  it("shows strings as they are and everything else as JSON", () => {
    expect(formatScriptValue("mirror")).toBe("mirror");
    expect(formatScriptValue(null)).toBe("null");
    expect(formatScriptValue(true)).toBe("true");
    expect(formatScriptValue(42)).toBe("42");
    expect(formatScriptValue({ a: 1 })).toBe('{"a":1}');
    expect(formatScriptValue(undefined)).toBe("unset");
  });

  it("does not throw on a value JSON cannot hold", () => {
    const loop: Record<string, unknown> = {};
    loop["self"] = loop;
    expect(formatScriptValue(loop)).toBe("[object Object]");
    expect(formatScriptValue(() => 1)).toContain("=>");
  });

  it("writes a change with an ASCII arrow", () => {
    expect(formatScriptChange({ field: "clone_mode", from: "bare", to: "mirror" })).toBe(
      "clone_mode: bare -> mirror",
    );
    expect(formatScriptChange({ field: "paused", from: false, to: true })).toBe(
      "paused: false -> true",
    );
  });
});

describe("plan and run summaries", () => {
  it("knows a plan that changes nothing, whatever it skipped", () => {
    expect(planChangesNothing(makeScriptPlan({ unchanged: 4, removeIgnored: 2 }))).toBe(true);
    expect(
      planChangesNothing(
        makeScriptPlan({ remove: [{ repoId: 1, url: "u", diskUsageBytes: null }] }),
      ),
    ).toBe(false);
  });

  it("words the ignored-remove notice for one and for many", () => {
    expect(removeIgnoredNotice(0)).toBe("");
    expect(removeIgnoredNotice(1)).toBe(
      "1 entry in remove was ignored because Enable removing repos is off.",
    );
    expect(removeIgnoredNotice(3)).toBe(
      "3 entries in remove were ignored because Enable removing repos is off.",
    );
  });

  it("summarizes a real run by what it did", () => {
    const run = makeScriptRun({
      trigger: "manual",
      dryRun: false,
      applied: { added: 2, updated: 1, removed: 0, failed: [] },
    });
    expect(runSummary(run)).toBe("2 added, 1 updated, 0 removed");
    expect(
      runSummary({ ...run, applied: { ...run.applied!, failed: [{ ref: "u", reason: "r" }] } }),
    ).toBe("2 added, 1 updated, 0 removed, 1 failed");
  });

  it("summarizes a dry run by what it would do", () => {
    expect(runSummary(makeScriptRun())).toBe("would change nothing");
    expect(
      runSummary(
        makeScriptRun({
          plan: makeScriptPlan({ add: [{ url: "u", paused: false, settings: {} }] }),
        }),
      ),
    ).toBe("would add 1, update 0, remove 0");
  });

  it("says so when a run left no plan", () => {
    expect(runSummary(makeScriptRun({ plan: null, outcome: "error", error: "boom" }))).toBe(
      "failed before it returned anything",
    );
    expect(runSummary(makeScriptRun({ plan: null }))).toBe("no details kept");
  });

  it("labels the schedule and the repository count", () => {
    expect(scheduleLabel({ enabled: true, intervalMinutes: 90 })).toBe("every 90 min");
    expect(scheduleLabel({ enabled: false, intervalMinutes: 90 })).toBe("off");
    expect(repoCountLabel(1)).toBe("1 repository");
    expect(repoCountLabel(3)).toBe("3 repositories");
  });
});

describe("diagnosticsFromError", () => {
  const diagnostics = [{ line: 3, column: 7, message: "Cannot find name 'x'." }];

  it("reads them from a refused save", () => {
    expect(diagnosticsFromError(new ApiClientError("invalid", "no", 400, { diagnostics }))).toEqual(
      diagnostics,
    );
  });

  it("is empty for any other error or a shape it does not know", () => {
    expect(
      diagnosticsFromError(new ApiClientError("conflict", "no", 409, { diagnostics })),
    ).toEqual([]);
    expect(diagnosticsFromError(new ApiClientError("invalid", "no", 400))).toEqual([]);
    expect(
      diagnosticsFromError(
        new ApiClientError("invalid", "no", 400, { diagnostics: [{ line: 0 }] }),
      ),
    ).toEqual([]);
    expect(diagnosticsFromError("boom")).toEqual([]);
    expect(diagnosticsFromError(null)).toEqual([]);
  });
});

describe("editor helpers", () => {
  const code = "const a = 1;\nconst b = 2;\n";

  it("turns a line and column into an offset", () => {
    expect(caretOffset(code, 1, 1)).toBe(0);
    expect(caretOffset(code, 2, 7)).toBe(19);
  });

  it("clamps a position outside the code", () => {
    expect(caretOffset(code, 1, 999)).toBe(12);
    expect(caretOffset(code, 99, 1)).toBe(code.length);
    expect(caretOffset(code, 0, 0)).toBe(0);
  });

  it("inserts two spaces over the selection", () => {
    expect(insertIndent("ab", 1, 1)).toEqual({ code: "a  b", caret: 3 });
    expect(insertIndent("abcd", 1, 3)).toEqual({ code: "a  d", caret: 3 });
  });
});
