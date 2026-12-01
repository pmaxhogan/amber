<script setup lang="ts">
import { computed, ref, watch } from "vue";
import Button from "primevue/button";
import InputNumber from "primevue/inputnumber";
import ToggleSwitch from "primevue/toggleswitch";
import {
  FORK_SYNC_INTERVAL_MINUTES_MAX,
  FORK_SYNC_MAX_FORKS_MAX,
  type ForkSyncState,
  type UpdateForkSync,
} from "@amber/shared";
import { normalizeError, type ApiClientError } from "../api/client.ts";
import { useApi } from "../api/provide.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { useToaster } from "../lib/toast.ts";
import ErrorState from "./ErrorState.vue";

/**
 * Fork backup on one repository: back up every fork of it, and the forks of
 * those. Admin only (the drawer only mounts it for the admin, and every route
 * behind it refuses anyone else).
 */
const props = defineProps<{
  repoId: number;
  /** The repository's path: a rename turns fork backup off, so it reloads. */
  path?: string;
}>();

const api = useApi();
const toast = useToaster();

const state = ref<ForkSyncState | null>(null);
const loadError = ref<ApiClientError | null>(null);
const busy = ref(false);
const running = ref(false);
const intervalDraft = ref<number | null>(null);
const maxDraft = ref<number | null>(null);

const forkSync = computed(() => state.value?.forkSync ?? null);
const enabled = computed(() => forkSync.value?.enabled === true);
const eligibility = computed(() => state.value?.eligibility ?? null);

/** A fork, or a forge with no fork listing: the switch cannot go on. */
const blocked = computed(
  () =>
    !enabled.value &&
    (eligibility.value?.status === "fork" || eligibility.value?.status === "unsupported"),
);

const dirty = computed(
  () =>
    forkSync.value !== null &&
    ((intervalDraft.value !== null && intervalDraft.value !== forkSync.value.intervalMinutes) ||
      (maxDraft.value !== null && maxDraft.value !== forkSync.value.maxForks)),
);

function adopt(next: ForkSyncState): void {
  state.value = next;
  intervalDraft.value = next.forkSync?.intervalMinutes ?? null;
  maxDraft.value = next.forkSync?.maxForks ?? null;
  running.value = next.running;
}

async function load(): Promise<void> {
  loadError.value = null;
  try {
    adopt(await api.getForkSync(props.repoId));
  } catch (cause) {
    loadError.value = normalizeError(cause);
  }
}

watch(
  () => props.repoId,
  () => {
    state.value = null;
    void load();
  },
  { immediate: true },
);

watch(
  () => props.path,
  () => {
    void load();
  },
);

async function save(input: UpdateForkSync, done: string): Promise<void> {
  busy.value = true;
  try {
    adopt(await api.updateForkSync(props.repoId, input));
    toast.success(done);
  } catch (cause) {
    toast.failure("Could not change fork backup", cause);
  } finally {
    busy.value = false;
  }
}

function setEnabled(value: boolean): void {
  const input: UpdateForkSync = { enabled: value };
  if (value && forkSync.value === null) {
    if (intervalDraft.value !== null) input.intervalMinutes = intervalDraft.value;
    if (maxDraft.value !== null) input.maxForks = maxDraft.value;
  }
  void save(input, value ? "Fork backup turned on" : "Fork backup turned off");
}

function saveLimits(): void {
  const input: UpdateForkSync = {};
  if (intervalDraft.value !== null) input.intervalMinutes = intervalDraft.value;
  if (maxDraft.value !== null) input.maxForks = maxDraft.value;
  void save(input, "Fork backup saved");
}

async function runNow(): Promise<void> {
  running.value = true;
  try {
    const result = await api.runForkSync(props.repoId);
    adopt(result.state);
    const summary = `Found ${String(result.found)}, added ${String(result.added)}`;
    if (result.error === null) {
      toast.success("Forks backed up", summary);
    } else {
      toast.warn("The fork run stopped early", `${summary}. ${result.error}`);
    }
  } catch (cause) {
    toast.failure("Could not back up the forks", cause);
  } finally {
    running.value = false;
  }
}
</script>

<template>
  <section class="fork-sync">
    <h3>Fork backup</h3>
    <ErrorState :error="loadError" @retry="load" />
    <template v-if="state !== null">
      <div class="amber-row fork-sync__toggle">
        <ToggleSwitch
          input-id="fork-sync-enabled"
          :model-value="enabled"
          :disabled="busy || blocked"
          @update:model-value="setEnabled"
        />
        <label for="fork-sync-enabled"
          >Back up every fork of this repository, and their forks</label
        >
      </div>
      <p v-if="!enabled && eligibility?.message" class="amber-note fork-sync__reason">
        {{ eligibility.message }}
      </p>
      <p class="amber-note">
        Admin only. Forks are listed with your own account on this forge, added as yours, and never
        removed by this: turning it off keeps every fork it added.
      </p>

      <div v-if="!blocked" class="fork-sync__fields">
        <div class="amber-field">
          <label for="fork-sync-interval">Look for new forks every</label>
          <InputNumber
            v-model="intervalDraft"
            input-id="fork-sync-interval"
            :min="1"
            :max="FORK_SYNC_INTERVAL_MINUTES_MAX"
            :use-grouping="false"
            placeholder="1440"
            suffix=" min"
          />
        </div>
        <div class="amber-field">
          <label for="fork-sync-max">At most</label>
          <InputNumber
            v-model="maxDraft"
            input-id="fork-sync-max"
            :min="1"
            :max="FORK_SYNC_MAX_FORKS_MAX"
            :use-grouping="false"
            placeholder="1000"
            suffix=" forks"
          />
        </div>
        <Button
          v-if="dirty"
          label="Save"
          size="small"
          :loading="busy"
          :disabled="busy"
          @click="saveLimits"
        />
      </div>

      <dl v-if="forkSync !== null" class="fork-sync__stats">
        <div>
          <dt>Last run</dt>
          <dd>{{ relativeTime(forkSync.lastRunAt) }}</dd>
        </div>
        <div>
          <dt>Next run</dt>
          <dd>{{ enabled ? absoluteTime(forkSync.nextRunAt) : "off" }}</dd>
        </div>
        <div>
          <dt>Forks found</dt>
          <dd>
            {{ forkSync.forksFound ?? "-" }}
            <span v-if="forkSync.truncated" class="amber-muted">
              (stopped at the limit, there are more)
            </span>
          </dd>
        </div>
        <div>
          <dt>Added by this</dt>
          <dd>{{ forkSync.reposAdded }}</dd>
        </div>
      </dl>
      <p v-if="forkSync?.lastError" class="amber-note fork-sync__error">
        {{ forkSync.lastError }}
      </p>

      <Button
        v-if="enabled"
        label="Look for forks now"
        size="small"
        severity="secondary"
        :loading="running"
        :disabled="running || busy"
        @click="runNow"
      />
    </template>
  </section>
</template>

<style scoped>
.fork-sync {
  margin-top: 1.25rem;
}

.fork-sync h3 {
  margin: 0 0 0.5rem;
  font-size: 0.8rem;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--p-text-muted-color);
}

.fork-sync__fields {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 0.75rem;
  margin: 0.75rem 0;
}

.fork-sync__stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr));
  gap: 0.75rem 1.25rem;
  margin: 0.75rem 0;
}

.fork-sync__stats dt {
  font-size: 0.75rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--p-text-muted-color);
}

.fork-sync__stats dd {
  margin: 0.15rem 0 0;
}

.fork-sync__error {
  color: var(--amber-error);
  word-break: break-word;
}
</style>
