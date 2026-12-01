import { afterEach, describe, expect, it, vi } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import InputNumber from "primevue/inputnumber";
import ScriptsPage from "../src/pages/ScriptsPage.vue";
import ConfirmDialog from "../src/components/ConfirmDialog.vue";
import { ApiClientError } from "../src/api/client.ts";
import { mountGlobals } from "./helpers/mount.ts";
import { clickButton, findButton, flush } from "./helpers/dom.ts";
import { makeScript, makeScriptPlan, makeScriptRun, stubApi } from "./helpers/stubApi.ts";

const TEMPLATE = "export default async function (mine, context) {\n  return {};\n}\n";
const REFERENCE = {
  types: "interface AmberRepo {\n  id: number;\n}",
  template: TEMPLATE,
  timeoutSeconds: 45,
  nodeVersion: "26.5.0",
  memoryMb: 256,
};

const MIRRORS = makeScript({ id: 1, name: "Node mirrors", uid: "aaaa1111bbbb" });
const PRUNER = makeScript({
  id: 2,
  name: "Pruner",
  uid: "cccc2222dddd",
  enabled: true,
  removeEnabled: true,
  intervalMinutes: 90,
  nextRunAt: 1_700_000_600_000,
  lastError: "TypeError: boom",
  repoCount: 1,
});

const ADDS_ONE = makeScriptRun({
  plan: makeScriptPlan({
    add: [{ url: "https://github.com/nodejs/node", paused: false, settings: {} }],
  }),
});

function buildApi(overrides: Record<string, unknown> = {}) {
  return stubApi({
    listScripts: vi.fn().mockResolvedValue([MIRRORS, PRUNER]),
    getScriptReference: vi.fn().mockResolvedValue(REFERENCE),
    createScript: vi.fn(async (input: Record<string, unknown>) => ({
      script: makeScript({ id: 9, uid: "eeee3333ffff", ...input }),
      check: { diagnostics: [], run: ADDS_ONE },
    })),
    updateScript: vi.fn(async (id: number, input: Record<string, unknown>) => ({
      script: makeScript({ id, ...input }),
      check: null,
    })),
    ...overrides,
  } as never);
}

async function mountPage(api = buildApi()) {
  const wrapper = mount(ScriptsPage, { global: mountGlobals({ api }), attachTo: document.body });
  await flush();
  return { wrapper, api };
}

type Page = Awaited<ReturnType<typeof mountPage>>["wrapper"];

function card(wrapper: Page, id: number) {
  return wrapper.find(`[data-testid="script-${id}"]`);
}

function visibleConfirm(wrapper: Page) {
  return wrapper.findAllComponents(ConfirmDialog).find((entry) => entry.props("visible") === true);
}

async function confirmVisible(wrapper: Page): Promise<void> {
  visibleConfirm(wrapper)?.vm.$emit("confirm");
  await flush();
}

function codeArea(wrapper: Page) {
  return wrapper.find<HTMLTextAreaElement>("#script-code");
}

function editor(wrapper: Page) {
  return wrapper.find('[data-testid="script-editor"]');
}

let mounted: VueWrapper | null = null;
afterEach(() => {
  mounted?.unmount();
  mounted = null;
  vi.unstubAllGlobals();
});

async function page(api = buildApi()) {
  const result = await mountPage(api);
  mounted = result.wrapper as unknown as VueWrapper;
  return result;
}

describe("scripts list", () => {
  it("lists each script with its id, schedule, repositories and last error", async () => {
    const { wrapper } = await page();

    expect(wrapper.findAll(".script-card")).toHaveLength(2);
    const mirrors = card(wrapper, 1);
    expect(mirrors.find("h2").text()).toBe("Node mirrors");
    expect(mirrors.find('[data-testid="script-uid"]').text()).toBe("aaaa1111bbbb");
    expect(mirrors.find('[data-testid="script-schedule"]').text()).toBe("schedule: off");
    expect(mirrors.text()).toContain("not scheduled");
    expect(mirrors.find('[data-testid="script-removes"]').exists()).toBe(false);
    expect(mirrors.find('[data-testid="script-last-error"]').exists()).toBe(false);

    const pruner = card(wrapper, 2);
    expect(pruner.find('[data-testid="script-schedule"]').text()).toBe("schedule: every 90 min");
    expect(pruner.find('[data-testid="script-removes"]').exists()).toBe(true);
    expect(pruner.find('[data-testid="script-last-error"]').text()).toContain("TypeError: boom");
    expect(pruner.text()).not.toContain("not scheduled");
  });

  it("shows the empty state, which opens the editor on the template", async () => {
    const { wrapper } = await page(buildApi({ listScripts: vi.fn().mockResolvedValue([]) }));

    expect(wrapper.text()).toContain("No custom scripts yet");
    expect(wrapper.find(".script-card").exists()).toBe(false);

    await clickButton(wrapper, "Write a script");
    await flush();
    expect(codeArea(wrapper).element.value).toBe(TEMPLATE);
  });

  it("shows the error with a retry when scripts cannot be loaded", async () => {
    const listScripts = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiClientError("forbidden", "Only the Amber admin can do that.", 403),
      )
      .mockResolvedValue([MIRRORS]);
    const { wrapper } = await page(buildApi({ listScripts }));

    expect(wrapper.text()).toContain("Only the Amber admin can do that.");
    expect(wrapper.text()).not.toContain("No custom scripts yet");
    expect(findButton(wrapper, "New script")?.attributes().disabled).toBeDefined();

    await clickButton(wrapper, "Try again");
    await flush();
    expect(wrapper.findAll(".script-card")).toHaveLength(1);
  });

  it("copies a script's id", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { wrapper } = await page();

    await card(wrapper, 1)
      .find('button[aria-label="Copy the id of Node mirrors"]')
      .trigger("click");
    await flush();
    expect(writeText).toHaveBeenCalledWith("aaaa1111bbbb");
  });

  it("copies agent instructions from the header without any script's code", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { wrapper } = await page();

    await clickButton(wrapper, "Copy agent instructions");
    await flush();

    const text = writeText.mock.calls[0]?.[0] as string;
    expect(text).toContain(REFERENCE.types);
    expect(text).not.toContain("## This script");
    expect(text.endsWith("===\n")).toBe(true);
  });

  it("survives a clipboard that refuses", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    const { wrapper } = await page();
    await card(wrapper, 1)
      .find('button[aria-label="Copy the id of Node mirrors"]')
      .trigger("click");
    await flush();
    expect(wrapper.findAll(".script-card")).toHaveLength(2);
  });
});

describe("script editor", () => {
  async function openNew(api = buildApi()) {
    const result = await page(api);
    await clickButton(result.wrapper, "New script");
    await flush();
    return result;
  }

  it("opens a new script on the template with both switches off", async () => {
    const { wrapper } = await openNew();

    expect(codeArea(wrapper).element.value).toBe(TEMPLATE);
    expect(codeArea(wrapper).attributes("spellcheck")).toBe("false");
    expect(wrapper.find<HTMLInputElement>("#script-enabled").element.checked).toBe(false);
    expect(wrapper.find<HTMLInputElement>("#script-remove-enabled").element.checked).toBe(false);
    expect(wrapper.find('[data-testid="script-remove-warning"]').text()).toBe(
      "When on, repositories this script lists under remove are deleted together with their backup files. A script can only remove repositories it added. When off, the remove list is ignored.",
    );
    // No name yet, so there is nothing to save.
    expect(findButton(wrapper, "Save")?.attributes().disabled).toBeDefined();
  });

  it("shows what a script receives and the sandbox limits", async () => {
    const { wrapper } = await openNew();
    const reference = editor(wrapper).find("details");

    expect(reference.find("summary").text()).toBe("What a script receives");
    expect(reference.find('[data-testid="script-types"]').text()).toBe(REFERENCE.types);
    expect(reference.text()).toContain(
      "Scripts run in a sandbox with internet access but no files, subprocesses or environment.",
    );
    expect(reference.text()).toContain("They are stopped after 45 seconds.");
  });

  it("creates with every field and shows the dry run of what was saved", async () => {
    const { wrapper, api } = await openNew();

    await wrapper.find("#script-name").setValue("  Mirrors  ");
    await clickButton(wrapper, "Save");
    await flush();

    expect(api.createScript).toHaveBeenCalledWith({
      name: "Mirrors",
      code: TEMPLATE,
      intervalMinutes: 1440,
      enabled: false,
      removeEnabled: false,
    });
    expect(editor(wrapper).find('[data-testid="script-result-heading"]').text()).toBe(
      "Dry run: nothing was changed. This is what a run would do.",
    );
    expect(editor(wrapper).find('[data-testid="script-add"]').text()).toContain(
      "https://github.com/nodejs/node",
    );
    expect(wrapper.find('[data-testid="script-result-note"]').text()).toContain("Saved.");
    expect(api.listScripts).toHaveBeenCalledTimes(2);
  });

  it("updates, not creates again, on a second save of a new script", async () => {
    const { wrapper, api } = await openNew();
    await wrapper.find("#script-name").setValue("Mirrors");
    await clickButton(wrapper, "Save");
    await flush();

    await wrapper.find("#script-enabled").setValue(true);
    await clickButton(wrapper, "Save");
    await flush();

    expect(api.createScript).toHaveBeenCalledTimes(1);
    expect(api.updateScript).toHaveBeenCalledWith(9, expect.objectContaining({ enabled: true }));
    // Nothing a dry run depends on changed: the old result is gone and the note says why.
    expect(editor(wrapper).find('[data-testid="script-result"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="script-result-note"]').text()).toContain("no new dry run");
  });

  it("shows the diagnostics of a refused save and keeps the editor open", async () => {
    const diagnostics = [{ line: 2, column: 3, message: "Cannot find name 'wanted'." }];
    const createScript = vi.fn().mockRejectedValue(
      new ApiClientError("invalid", "The script has errors, so it was not saved.", 400, {
        diagnostics,
      }),
    );
    const { wrapper, api } = await openNew(buildApi({ createScript }));

    await wrapper.find("#script-name").setValue("Mirrors");
    await clickButton(wrapper, "Save");
    await flush();

    expect(editor(wrapper).exists()).toBe(true);
    expect(codeArea(wrapper).element.value).toBe(TEMPLATE);
    const items = wrapper.findAll('[data-testid="script-diagnostics"] li');
    expect(items).toHaveLength(1);
    expect(items[0]?.text()).toContain("2:3");
    expect(items[0]?.text()).toContain("Cannot find name 'wanted'.");
    expect(wrapper.find('[data-testid="script-result-note"]').text()).toBe(
      "The script has errors, so it was not saved.",
    );
    // Nothing was saved, so the list was not reloaded and Save still creates.
    expect(api.listScripts).toHaveBeenCalledTimes(1);

    // Clicking the error puts the caret on it: line 2, column 3.
    await items[0]?.find("button").trigger("click");
    expect(codeArea(wrapper).element.selectionStart).toBe(TEMPLATE.indexOf("\n") + 1 + 2);
  });

  it("keeps an earlier result when a save fails for another reason", async () => {
    const createScript = vi.fn().mockRejectedValue(new ApiClientError("http_500", "boom", 500));
    const { wrapper } = await openNew(buildApi({ createScript }));

    await wrapper.find("#script-name").setValue("Mirrors");
    await clickButton(wrapper, "Save");
    await flush();

    expect(editor(wrapper).exists()).toBe(true);
    expect(wrapper.find('[data-testid="script-result-note"]').exists()).toBe(false);
  });

  it("checks unsaved code without saving, passing the remove switch", async () => {
    const checkScript = vi.fn().mockResolvedValue({
      diagnostics: [],
      run: makeScriptRun({ id: null, plan: makeScriptPlan({ removeIgnored: 2 }) }),
    });
    const { wrapper, api } = await openNew(buildApi({ checkScript }));

    await clickButton(wrapper, "Check");
    await flush();

    expect(checkScript).toHaveBeenCalledWith({ code: TEMPLATE, removeEnabled: false });
    expect(api.createScript).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="script-result-note"]').text()).toBe(
      "Checked only. Nothing was saved.",
    );
    expect(wrapper.find('[data-testid="script-remove-ignored"]').text()).toBe(
      "2 entries in remove were ignored because Enable removing repos is off.",
    );
  });

  it("checks an existing script as that script, with the switch as it is set now", async () => {
    const { wrapper, api } = await page();
    await clickButton(card(wrapper, 1) as never, "Edit");
    await flush();

    expect(wrapper.find<HTMLInputElement>("#script-name").element.value).toBe("Node mirrors");
    expect(editor(wrapper).text()).toContain("aaaa1111bbbb");
    await wrapper.find("#script-remove-enabled").setValue(true);
    await codeArea(wrapper).setValue("export default () => ({});\n");
    await clickButton(wrapper, "Check");
    await flush();

    expect(api.checkScript).toHaveBeenCalledWith({
      code: "export default () => ({});\n",
      scriptId: 1,
      removeEnabled: true,
    });
    expect(api.updateScript).not.toHaveBeenCalled();
  });

  it("reports a check that could not run", async () => {
    const checkScript = vi.fn().mockRejectedValue(new ApiClientError("conflict", "busy", 409));
    const { wrapper } = await openNew(buildApi({ checkScript }));
    await clickButton(wrapper, "Check");
    await flush();
    expect(wrapper.find('[data-testid="script-result-note"]').exists()).toBe(false);
  });

  it("saves an edit with a PATCH", async () => {
    const { wrapper, api } = await page();
    await clickButton(card(wrapper, 2) as never, "Edit");
    await flush();

    await wrapper.find("#script-name").setValue("Pruner v2");
    await clickButton(wrapper, "Save");
    await flush();

    expect(api.updateScript).toHaveBeenCalledWith(2, {
      name: "Pruner v2",
      code: PRUNER.code,
      intervalMinutes: 90,
      enabled: true,
      removeEnabled: true,
    });
    expect(api.createScript).not.toHaveBeenCalled();
  });

  it("shows the interval only while the script runs on a schedule", async () => {
    const { wrapper } = await openNew();
    expect(wrapper.find("#script-interval").exists()).toBe(false);

    await wrapper.find("#script-enabled").setValue(true);
    await flush();
    expect(wrapper.find("#script-interval").exists()).toBe(true);

    await wrapper.find("#script-enabled").setValue(false);
    await flush();
    expect(wrapper.find("#script-interval").exists()).toBe(false);
  });

  it("saves an unscheduled script with a blank interval as the stored one", async () => {
    const { wrapper, api } = await openNew();
    await wrapper.find("#script-name").setValue("Mirrors");
    await wrapper.find("#script-enabled").setValue(true);
    await flush();
    wrapper
      .findAllComponents(InputNumber)
      .find((entry) => entry.props("inputId") === "script-interval")
      ?.vm.$emit("update:modelValue", null);
    await wrapper.find("#script-enabled").setValue(false);
    await flush();

    await clickButton(wrapper, "Save");
    await flush();
    expect(api.createScript).toHaveBeenCalledWith(
      expect.objectContaining({ intervalMinutes: 1440, enabled: false }),
    );
  });

  it("copies agent instructions carrying the code in the editor", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { wrapper } = await openNew();
    await codeArea(wrapper).setValue("export default () => ({ upsert: ['x'] });\n");

    await wrapper.find("button.script-form__copy-agent").trigger("click");
    await flush();

    const text = writeText.mock.calls[0]?.[0] as string;
    expect(text).toContain("You are writing a custom script for Amber.");
    expect(text).toContain("Node.js 26.5.0");
    expect(text).toContain("export default () => ({ upsert: ['x'] });");
    expect(text.endsWith("===\n")).toBe(true);
  });

  it("will not save a scheduled script without an interval", async () => {
    const { wrapper, api } = await openNew();
    await wrapper.find("#script-name").setValue("Mirrors");
    await wrapper.find("#script-enabled").setValue(true);
    await flush();
    wrapper
      .findAllComponents(InputNumber)
      .find((entry) => entry.props("inputId") === "script-interval")
      ?.vm.$emit("update:modelValue", null);
    await flush();

    expect(findButton(wrapper, "Save")?.attributes().disabled).toBeDefined();
    expect(api.createScript).not.toHaveBeenCalled();
  });

  it("inserts two spaces on Tab and keeps the caret after them", async () => {
    const { wrapper } = await openNew();
    const area = codeArea(wrapper);
    await area.setValue("ab");
    area.element.setSelectionRange(1, 1);

    await area.trigger("keydown", { key: "Tab" });
    await flush();

    expect(area.element.value).toBe("a  b");
    expect(area.element.selectionStart).toBe(3);

    // Shift+Tab is left alone, so the keyboard can still leave the field.
    await area.trigger("keydown", { key: "Tab", shiftKey: true });
    await flush();
    expect(area.element.value).toBe("a  b");
  });
});

describe("running a script", () => {
  it("confirms Run now without mentioning deletion while removing is off", async () => {
    const { wrapper, api } = await page();

    await clickButton(card(wrapper, 1) as never, "Run now");
    await flush();
    expect(api.runScript).not.toHaveBeenCalled();
    const message = String(visibleConfirm(wrapper)?.props("message"));
    expect(message).toContain("Node mirrors");
    expect(message).not.toContain("delete");
    expect(message).toContain("cannot remove any");
    expect(visibleConfirm(wrapper)?.props("danger")).toBe(false);
  });

  it("says Run now may delete repositories and their backup files when removing is on", async () => {
    const runScript = vi.fn().mockResolvedValue(
      makeScriptRun({
        trigger: "manual",
        dryRun: false,
        plan: makeScriptPlan({
          remove: [{ repoId: 5, url: "https://github.com/c/d", diskUsageBytes: 2048 }],
        }),
        applied: { added: 0, updated: 0, removed: 1, failed: [] },
      }),
    );
    const { wrapper, api } = await page(buildApi({ runScript }));

    await clickButton(card(wrapper, 2) as never, "Run now");
    await flush();
    const confirm = visibleConfirm(wrapper);
    expect(String(confirm?.props("message"))).toContain(
      "may delete repositories and their backup files",
    );
    expect(confirm?.props("danger")).toBe(true);

    await confirmVisible(wrapper);

    expect(runScript).toHaveBeenCalledWith(2, false);
    expect(visibleConfirm(wrapper)).toBeUndefined();
    expect(wrapper.find('[data-testid="script-result-heading"]').text()).toBe(
      "Real run: the changes below were applied.",
    );
    expect(wrapper.find('[data-testid="script-applied"]').text()).toContain("1 removed");
    expect(api.listScripts).toHaveBeenCalledTimes(2);
  });

  it("dry runs without a confirmation and shows what it would do", async () => {
    const runScript = vi.fn().mockResolvedValue(ADDS_ONE);
    const { wrapper } = await page(buildApi({ runScript }));

    await clickButton(card(wrapper, 1) as never, "Dry run");
    await flush();

    expect(runScript).toHaveBeenCalledWith(1, true);
    expect(visibleConfirm(wrapper)).toBeUndefined();
    expect(wrapper.find('[data-testid="script-result-heading"]').text()).toContain("Dry run");
    expect(wrapper.find('[data-testid="script-add"] h3').text()).toBe("Would add (1)");
  });

  it("shows the result of a run that failed", async () => {
    const runScript = vi
      .fn()
      .mockResolvedValue(makeScriptRun({ outcome: "error", error: "timed out", plan: null }));
    const { wrapper } = await page(buildApi({ runScript }));
    await clickButton(card(wrapper, 1) as never, "Dry run");
    await flush();
    expect(wrapper.find('[data-testid="script-error"]').text()).toBe("timed out");
  });

  it("keeps the confirmation open when the script is already running", async () => {
    const runScript = vi
      .fn()
      .mockRejectedValue(new ApiClientError("conflict", "This script is already running.", 409));
    const { wrapper } = await page(buildApi({ runScript }));

    await clickButton(card(wrapper, 1) as never, "Run now");
    await flush();
    await confirmVisible(wrapper);

    expect(visibleConfirm(wrapper)).toBeDefined();
    expect(wrapper.find('[data-testid="script-result-heading"]').exists()).toBe(false);
    // The row is usable again once the refusal came back.
    expect(findButton(card(wrapper, 1) as never, "Dry run")?.attributes().disabled).toBeUndefined();
  });

  it("leaves another script's confirmation open when a dry run finishes", async () => {
    const runScript = vi.fn().mockResolvedValue(
      makeScriptRun({
        trigger: "manual",
        dryRun: false,
        applied: { added: 0, updated: 0, removed: 0, failed: [{ ref: "u", reason: "r" }] },
      }),
    );
    const { wrapper } = await page(buildApi({ runScript }));

    await clickButton(card(wrapper, 2) as never, "Run now");
    await flush();
    await clickButton(card(wrapper, 1) as never, "Dry run");
    await flush();

    expect(String(visibleConfirm(wrapper)?.props("message"))).toContain("Pruner");
    expect(wrapper.find('[data-testid="script-failed"]').text()).toContain("u - r");
  });

  it("locks a script's run buttons while it runs", async () => {
    let finish: (run: unknown) => void = () => undefined;
    const runScript = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { wrapper } = await page(buildApi({ runScript }));

    await clickButton(card(wrapper, 1) as never, "Dry run");
    await flush();
    expect(findButton(card(wrapper, 1) as never, "Run now")?.attributes().disabled).toBeDefined();
    expect(findButton(card(wrapper, 2) as never, "Run now")?.attributes().disabled).toBeUndefined();

    finish(makeScriptRun());
    await flush();
    expect(findButton(card(wrapper, 1) as never, "Run now")?.attributes().disabled).toBeUndefined();
  });
});

describe("script history", () => {
  it("lists runs newest first, each opening to the full result", async () => {
    const listScriptRuns = vi.fn().mockResolvedValue([
      makeScriptRun({
        id: 12,
        trigger: "schedule",
        dryRun: false,
        applied: { added: 2, updated: 0, removed: 0, failed: [] },
      }),
      makeScriptRun({ id: 11, outcome: "error", error: "boom", plan: null }),
    ]);
    const { wrapper } = await page(buildApi({ listScriptRuns }));

    await clickButton(card(wrapper, 1) as never, "History");
    await flush();

    expect(listScriptRuns).toHaveBeenCalledWith(1);
    const rows = wrapper.findAll('[data-testid="script-history"] li details');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.find("summary").text()).toContain("scheduled");
    expect(rows[0]?.find("summary").text()).toContain("2 added, 0 updated, 0 removed");
    expect(rows[1]?.find("summary").text()).toContain("dry run");
    expect(rows[1]?.find("summary").text()).toContain("failed before it returned anything");
    expect(rows[0]?.find('[data-testid="script-result-heading"]').text()).toContain("Real run");
    expect(rows[1]?.find('[data-testid="script-error"]').text()).toBe("boom");
  });

  it("says so when a script has never run", async () => {
    const { wrapper } = await page();
    await clickButton(card(wrapper, 1) as never, "History");
    await flush();
    expect(wrapper.find('[data-testid="script-history"]').text()).toContain(
      "This script has not run yet.",
    );
  });

  it("shows a history that cannot be loaded, with a retry", async () => {
    const listScriptRuns = vi
      .fn()
      .mockRejectedValueOnce(new ApiClientError("http_500", "history broke", 500))
      .mockResolvedValue([makeScriptRun()]);
    const { wrapper } = await page(buildApi({ listScriptRuns }));

    await clickButton(card(wrapper, 1) as never, "History");
    await flush();
    const history = wrapper.find('[data-testid="script-history"]');
    expect(history.text()).toContain("history broke");

    await clickButton(history as never, "Try again");
    await flush();
    expect(wrapper.findAll('[data-testid="script-history"] li')).toHaveLength(1);
  });
});

describe("deleting a script", () => {
  it("confirms first, saying its repositories are kept, then reloads", async () => {
    const { wrapper, api } = await page();

    await clickButton(card(wrapper, 2) as never, "Delete");
    await flush();
    expect(api.deleteScript).not.toHaveBeenCalled();
    const message = String(visibleConfirm(wrapper)?.props("message"));
    expect(message).toContain("Pruner");
    expect(message).toContain("Its repositories are kept (1 repository)");

    await confirmVisible(wrapper);

    expect(api.deleteScript).toHaveBeenCalledWith(2);
    expect(visibleConfirm(wrapper)).toBeUndefined();
    expect(api.listScripts).toHaveBeenCalledTimes(2);
  });

  it("keeps the confirmation open when the delete fails", async () => {
    const deleteScript = vi.fn().mockRejectedValue(new ApiClientError("http_500", "boom", 500));
    const { wrapper, api } = await page(buildApi({ deleteScript }));

    await clickButton(card(wrapper, 1) as never, "Delete");
    await flush();
    await confirmVisible(wrapper);

    expect(visibleConfirm(wrapper)).toBeDefined();
    expect(api.listScripts).toHaveBeenCalledTimes(1);
  });
});
