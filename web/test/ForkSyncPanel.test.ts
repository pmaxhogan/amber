import { describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import InputNumber from "primevue/inputnumber";
import ToggleSwitch from "primevue/toggleswitch";
import ForkSyncPanel from "../src/components/ForkSyncPanel.vue";
import RepoDetailDrawer from "../src/components/RepoDetailDrawer.vue";
import { ApiClientError } from "../src/api/client.ts";
import { mountGlobals } from "./helpers/mount.ts";
import { clickButton, findButton, flush } from "./helpers/dom.ts";
import {
  makeForge,
  makeForkSync,
  makeForkSyncState,
  makeRepo,
  makeUser,
  stubApi,
} from "./helpers/stubApi.ts";

async function mountPanel(overrides: Record<string, unknown> = {}) {
  const api = stubApi(overrides as never);
  const wrapper = mount(ForkSyncPanel, {
    props: { repoId: 42 },
    global: mountGlobals({ api }),
  });
  await flush();
  return { wrapper, api };
}

function toggle(wrapper: Awaited<ReturnType<typeof mountPanel>>["wrapper"]) {
  return wrapper.findComponent(ToggleSwitch);
}

describe("ForkSyncPanel", () => {
  it("turns fork backup on for an eligible repository with the limits typed first", async () => {
    const on = makeForkSyncState({ forkSync: makeForkSync({ maxForks: 50 }) });
    const updateForkSync = vi.fn().mockResolvedValue(on);
    const { wrapper, api } = await mountPanel({ updateForkSync });

    expect(api.getForkSync).toHaveBeenCalledWith(42);
    expect(toggle(wrapper).props("disabled")).toBe(false);
    expect(findButton(wrapper, "Look for forks now")).toBeUndefined();

    const inputs = wrapper.findAllComponents(InputNumber);
    await inputs[1]!.vm.$emit("update:modelValue", 50);
    await toggle(wrapper).vm.$emit("update:modelValue", true);
    await flush();

    expect(updateForkSync).toHaveBeenCalledWith(42, { enabled: true, maxForks: 50 });
    expect(wrapper.text()).toContain("Added by this");
    expect(findButton(wrapper, "Look for forks now")).toBeDefined();
  });

  it("cannot be turned on for a fork, and says why", async () => {
    const { wrapper } = await mountPanel({
      getForkSync: vi.fn().mockResolvedValue(
        makeForkSyncState({
          eligibility: { status: "fork", message: "This repository is a fork of acme/tool." },
        }),
      ),
    });

    expect(toggle(wrapper).props("disabled")).toBe(true);
    expect(wrapper.text()).toContain("This repository is a fork of acme/tool.");
    expect(wrapper.findAllComponents(InputNumber)).toHaveLength(0);
  });

  it("shows what the last run found, including a cut-short walk and its error", async () => {
    const { wrapper } = await mountPanel({
      getForkSync: vi.fn().mockResolvedValue(
        makeForkSyncState({
          forkSync: makeForkSync({
            forksFound: 1000,
            truncated: true,
            lastError: "Stopped after finding 1000 forks: rate limited",
          }),
        }),
      ),
    });
    const text = wrapper.text();
    expect(text).toContain("1000");
    expect(text).toContain("stopped at the limit");
    expect(text).toContain("Stopped after finding 1000 forks: rate limited");
  });

  it("saves changed limits and runs on demand", async () => {
    const state = makeForkSyncState({ forkSync: makeForkSync() });
    const updateForkSync = vi
      .fn()
      .mockResolvedValue(makeForkSyncState({ forkSync: makeForkSync({ intervalMinutes: 60 }) }));
    const runForkSync = vi.fn().mockResolvedValue({
      state,
      found: 4,
      added: 2,
      alreadyBackedUp: 2,
      overLimit: 0,
      truncated: false,
      error: null,
    });
    const { wrapper } = await mountPanel({
      getForkSync: vi.fn().mockResolvedValue(state),
      updateForkSync,
      runForkSync,
    });

    expect(findButton(wrapper, "Save")).toBeUndefined();
    await wrapper.findAllComponents(InputNumber)[0]!.vm.$emit("update:modelValue", 60);
    await clickButton(wrapper, "Save");
    await flush();
    expect(updateForkSync).toHaveBeenCalledWith(42, { intervalMinutes: 60, maxForks: 1000 });

    await clickButton(wrapper, "Look for forks now");
    await flush();
    expect(runForkSync).toHaveBeenCalledWith(42);

    await toggle(wrapper).vm.$emit("update:modelValue", false);
    await flush();
    expect(updateForkSync).toHaveBeenLastCalledWith(42, { enabled: false });
  });

  it("keeps the panel usable when a change or a run is refused", async () => {
    const refusal = new ApiClientError(
      "conflict",
      "Amber could not confirm with the forge that this repository is not a fork.",
      409,
    );
    const { wrapper } = await mountPanel({
      getForkSync: vi
        .fn()
        .mockResolvedValue(makeForkSyncState({ forkSync: makeForkSync({ enabled: true }) })),
      updateForkSync: vi.fn().mockRejectedValue(refusal),
      runForkSync: vi.fn().mockRejectedValue(refusal),
    });
    await clickButton(wrapper, "Look for forks now");
    await toggle(wrapper).vm.$emit("update:modelValue", false);
    await flush();
    expect(toggle(wrapper).props("disabled")).toBe(false);
    expect(toggle(wrapper).props("modelValue")).toBe(true);
  });

  it("reloads when the repository is renamed, which turns fork backup off", async () => {
    const getForkSync = vi
      .fn()
      .mockResolvedValueOnce(makeForkSyncState({ forkSync: makeForkSync({ enabled: true }) }))
      .mockResolvedValue(makeForkSyncState({ forkSync: makeForkSync({ enabled: false }) }));
    const api = stubApi({ getForkSync } as never);
    const wrapper = mount(ForkSyncPanel, {
      props: { repoId: 42, path: "acme/tool" },
      global: mountGlobals({ api }),
    });
    await flush();
    expect(toggle(wrapper).props("modelValue")).toBe(true);

    await wrapper.setProps({ path: "acme/renamed" });
    await flush();
    expect(getForkSync).toHaveBeenCalledTimes(2);
    expect(toggle(wrapper).props("modelValue")).toBe(false);
  });

  it("shows a load failure with a retry", async () => {
    const getForkSync = vi
      .fn()
      .mockRejectedValueOnce(new ApiClientError("internal", "x", 500))
      .mockResolvedValue(makeForkSyncState());
    const { wrapper } = await mountPanel({ getForkSync });
    expect(wrapper.findComponent(ToggleSwitch).exists()).toBe(false);
    await clickButton(wrapper, "Try again");
    await flush();
    expect(wrapper.findComponent(ToggleSwitch).exists()).toBe(true);
  });
});

describe("fork backup in the repository drawer", () => {
  const forge = makeForge({ id: 1, host: "github.com", kind: "github" });
  const repo = makeRepo({ id: 42, path: "acme/tool" });

  it("is offered to the admin only", async () => {
    const adminApi = stubApi();
    const admin = mount(RepoDetailDrawer, {
      props: { repo, visible: true, forges: [forge], accounts: [] },
      global: mountGlobals({ api: adminApi }),
    });
    await flush();
    expect(admin.findComponent(ForkSyncPanel).exists()).toBe(true);

    const friendApi = stubApi();
    const friend = mount(RepoDetailDrawer, {
      props: { repo: { ...repo, mine: true }, visible: true, forges: [forge], accounts: [] },
      global: mountGlobals({ api: friendApi, me: makeUser({ modify_others: true }) }),
    });
    await flush();
    expect(friend.findComponent(ForkSyncPanel).exists()).toBe(false);
    expect(friendApi.getForkSync).not.toHaveBeenCalled();
  });
});
