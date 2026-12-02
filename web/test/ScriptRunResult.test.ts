import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import type { ScriptDiagnostic, ScriptRun } from "@amber/shared";
import ScriptRunResult from "../src/components/ScriptRunResult.vue";
import { mountGlobals } from "./helpers/mount.ts";
import { makeScriptPlan, makeScriptRun } from "./helpers/stubApi.ts";

function render(props: { run?: ScriptRun | null; diagnostics?: ScriptDiagnostic[] }) {
  return mount(ScriptRunResult, { props, global: mountGlobals() });
}

const FULL_PLAN = makeScriptPlan({
  add: [
    {
      url: "https://github.com/nodejs/node",
      paused: false,
      settings: {},
      forkSync: { enabled: true, intervalMinutes: 60, maxForks: 50 },
    },
    {
      url: "https://github.com/denoland/deno",
      paused: true,
      settings: { clone_mode: "mirror", shallow_depth: 5 },
    },
  ],
  update: [
    {
      repoId: 4,
      url: "https://github.com/a/b",
      changes: [
        { field: "paused", from: false, to: true },
        { field: "clone_mode", from: "bare", to: null },
        { field: "forkSync.enabled", from: false, to: true },
      ],
    },
  ],
  remove: [{ repoId: 5, url: "https://github.com/c/d", diskUsageBytes: 1_048_576 }],
  unchanged: 7,
  skipped: [{ ref: "not a url", reason: "Not a repository URL." }],
  removeIgnored: 0,
});

describe("ScriptRunResult", () => {
  it("renders nothing for no run and no diagnostics", () => {
    const wrapper = render({});
    expect(wrapper.find('[data-testid="script-result"]').text()).toBe("");
  });

  it("lists diagnostics as line:column message and reports a click", async () => {
    const diagnostics = [
      { line: 3, column: 7, message: "Cannot find name 'wanted'." },
      { line: 9, column: 1, message: "Unexpected token." },
    ];
    // A run is ignored while there are errors: the code never ran.
    const wrapper = render({ diagnostics, run: makeScriptRun() });

    const items = wrapper.findAll('[data-testid="script-diagnostics"] li');
    expect(items).toHaveLength(2);
    expect(items[0]?.text()).toContain("3:7");
    expect(items[0]?.text()).toContain("Cannot find name 'wanted'.");
    expect(wrapper.text()).toContain("2 errors in the script. Nothing was run.");
    expect(wrapper.find('[data-testid="script-result-heading"]').exists()).toBe(false);

    await items[1]?.find("button").trigger("click");
    expect(wrapper.emitted("goto")?.[0]).toEqual([diagnostics[1]]);
  });

  it("heads a dry run as a dry run and words every list as what would happen", () => {
    const wrapper = render({ run: makeScriptRun({ plan: FULL_PLAN }) });

    expect(wrapper.find('[data-testid="script-result-heading"]').text()).toBe(
      "Dry run: nothing was changed. This is what a run would do.",
    );
    const add = wrapper.find('[data-testid="script-add"]');
    expect(add.find("h3").text()).toBe("Would add (2)");
    expect(add.text()).toContain("https://github.com/nodejs/node");
    expect(add.text()).toContain("paused");
    expect(add.text()).toContain("clone_mode: mirror, shallow_depth: 5");
    // Only the entry that asked for fork backup says so.
    const forkSync = add.findAll('[data-testid="script-add-fork-sync"]');
    expect(forkSync.map((node) => node.text())).toEqual([
      "- fork backup on, every 60 min, up to 50 forks",
    ]);

    const update = wrapper.find('[data-testid="script-update"]');
    expect(update.find("h3").text()).toBe("Would update (1)");
    expect(update.text()).toContain("paused: false -> true");
    expect(update.text()).toContain("clone_mode: bare -> null");
    expect(update.text()).toContain("forkSync.enabled: false -> true");

    const remove = wrapper.find('[data-testid="script-remove"]');
    expect(remove.find("h3").text()).toBe("Would remove (1), backup files included");
    expect(remove.text()).toContain("https://github.com/c/d");
    expect(remove.text()).toContain("1.00 MB");

    expect(wrapper.find('[data-testid="script-unchanged"]').text()).toContain("7 repositories");
    expect(wrapper.find('[data-testid="script-skipped"]').text()).toContain(
      "not a url - Not a repository URL.",
    );
    expect(wrapper.find('[data-testid="script-nothing"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="script-applied"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="script-remove-ignored"]').exists()).toBe(false);
  });

  it("says plainly when a dry run would change nothing", () => {
    const wrapper = render({ run: makeScriptRun({ plan: makeScriptPlan({ unchanged: 1 }) }) });
    expect(wrapper.find('[data-testid="script-nothing"]').text()).toBe(
      "The script would change nothing.",
    );
    expect(wrapper.find('[data-testid="script-unchanged"]').text()).toContain(
      "1 repository already as the script wants it.",
    );
    expect(wrapper.find('[data-testid="script-add"]').exists()).toBe(false);
    expect(wrapper.find("details").exists()).toBe(false);
  });

  it("warns that remove entries were ignored while removing is off", () => {
    const wrapper = render({ run: makeScriptRun({ plan: makeScriptPlan({ removeIgnored: 2 }) }) });
    expect(wrapper.find('[data-testid="script-remove-ignored"]').text()).toBe(
      "2 entries in remove were ignored because Enable removing repos is off.",
    );
  });

  it("heads a real run as real, with what was applied and what failed", () => {
    const wrapper = render({
      run: makeScriptRun({
        trigger: "manual",
        dryRun: false,
        plan: FULL_PLAN,
        applied: {
          added: 1,
          updated: 1,
          removed: 1,
          failed: [{ ref: "https://github.com/denoland/deno", reason: "Host not enabled." }],
        },
      }),
    });

    expect(wrapper.find('[data-testid="script-result-heading"]').text()).toBe(
      "Real run: changes were applied, but some failed. See Failed below.",
    );
    expect(wrapper.text()).not.toContain("Dry run");
    expect(wrapper.find('[data-testid="script-applied"]').text()).toBe(
      "1 added, 1 updated, 1 removed, 1 failed.",
    );
    const failed = wrapper.find('[data-testid="script-failed"]');
    expect(failed.find("h3").text()).toBe("Failed (1)");
    expect(failed.text()).toContain("https://github.com/denoland/deno - Host not enabled.");
    // No "Would" under a real run.
    expect(wrapper.find('[data-testid="script-add"] h3').text()).toBe("Add (2)");
    expect(wrapper.find('[data-testid="script-remove"] h3').text()).toContain("Remove (1)");
  });

  it("says a real run with an empty plan changed nothing", () => {
    const wrapper = render({
      run: makeScriptRun({
        trigger: "schedule",
        dryRun: false,
        applied: { added: 0, updated: 0, removed: 0, failed: [] },
      }),
    });
    expect(wrapper.find('[data-testid="script-nothing"]').text()).toBe(
      "The script changed nothing.",
    );
    expect(wrapper.find('[data-testid="script-result-heading"]').text()).toBe(
      "Real run: the changes below were applied.",
    );
    expect(wrapper.find('[data-testid="script-failed"]').exists()).toBe(false);
    expect(wrapper.text()).toContain("scheduled");
  });

  it("shows the error of a failed run, and that a real one changed nothing", () => {
    const wrapper = render({
      run: makeScriptRun({
        trigger: "manual",
        dryRun: false,
        outcome: "error",
        error: "TypeError: wanted is not iterable\n    at default (script.js:4:3)",
        plan: null,
      }),
    });
    expect(wrapper.find('[data-testid="script-result-heading"]').text()).toBe(
      "Real run: it failed, so nothing was changed.",
    );
    expect(wrapper.find('[data-testid="script-error"]').text()).toContain(
      "TypeError: wanted is not iterable",
    );
    expect(wrapper.find('[data-testid="script-nothing"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="script-no-plan"]').exists()).toBe(false);
  });

  it("does not call a missing plan an empty one", () => {
    const wrapper = render({ run: makeScriptRun({ plan: null }) });
    expect(wrapper.find('[data-testid="script-nothing"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="script-no-plan"]').text()).toBe(
      "The details of this run were not kept.",
    );
  });

  it("keeps console output collapsed, and notes when it was truncated", () => {
    const whole = render({ run: makeScriptRun({ logs: "fetched 3 repos\ndone" }) });
    const details = whole.find("details");
    expect(details.attributes("open")).toBeUndefined();
    expect(details.find("summary").text()).toBe("Console output");
    expect(whole.find('[data-testid="script-logs"]').text()).toBe("fetched 3 repos\ndone");
    expect(whole.find('[data-testid="script-logs-truncated"]').exists()).toBe(false);

    const cut = render({ run: makeScriptRun({ logs: "aaaa", logsTruncated: true }) });
    expect(cut.find('[data-testid="script-logs-truncated"]').text()).toContain("truncated");
  });

  it("renders hostile text as text, never as markup", () => {
    const hostile = '<img src=x onerror="alert(1)">';
    const wrapper = render({
      run: makeScriptRun({
        error: hostile,
        logs: hostile,
        plan: makeScriptPlan({
          add: [{ url: hostile, paused: false, settings: { clone_mode: hostile } }],
          skipped: [{ ref: hostile, reason: hostile }],
        }),
      }),
    });
    expect(wrapper.find("img").exists()).toBe(false);
    expect(wrapper.find('[data-testid="script-error"]').text()).toBe(hostile);
  });
});
