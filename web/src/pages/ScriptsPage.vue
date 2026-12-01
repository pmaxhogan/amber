<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import Button from "primevue/button";
import Dialog from "primevue/dialog";
import InputNumber from "primevue/inputnumber";
import InputText from "primevue/inputtext";
import Tag from "primevue/tag";
import ToggleSwitch from "primevue/toggleswitch";
import {
  SCRIPT_INTERVAL_MINUTES_DEFAULT,
  SCRIPT_INTERVAL_MINUTES_MAX,
  SCRIPT_NAME_MAX,
  type Script,
  type ScriptCheck,
  type ScriptDiagnostic,
  type ScriptReference,
  type ScriptRun,
} from "@amber/shared";
import { normalizeError, type ApiClientError } from "../api/client.ts";
import { useApi } from "../api/provide.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import {
  agentInstructions,
  caretOffset,
  diagnosticsFromError,
  insertIndent,
  repoCountLabel,
  runSummary,
  scheduleLabel,
  TRIGGER_LABELS,
} from "../lib/scripts.ts";
import { useToaster } from "../lib/toast.ts";
import AppIcon from "../components/AppIcon.vue";
import ConfirmDialog from "../components/ConfirmDialog.vue";
import EmptyState from "../components/EmptyState.vue";
import ErrorState from "../components/ErrorState.vue";
import ListSkeleton from "../components/ListSkeleton.vue";
import OutcomeBadge from "../components/OutcomeBadge.vue";
import PageHeader from "../components/PageHeader.vue";
import ScriptRunResult from "../components/ScriptRunResult.vue";

const api = useApi();
const toast = useToaster();

const scripts = ref<Script[]>([]);
const reference = ref<ScriptReference | null>(null);
const loading = ref(false);
const error = ref<ApiClientError | null>(null);

async function load(): Promise<void> {
  loading.value = true;
  try {
    // The reference never changes while the server runs, so it is read once.
    const [rows, material] = await Promise.all([
      api.listScripts(),
      reference.value ?? api.getScriptReference(),
    ]);
    scripts.value = rows;
    reference.value = material;
    error.value = null;
  } catch (cause) {
    error.value = normalizeError(cause);
  } finally {
    loading.value = false;
  }
}

/**
 * Copies a brief for a coding agent. From the editor it carries the code and
 * the remove switch as they stand there, saved or not.
 */
async function copyAgentInstructions(fromEditor: boolean): Promise<void> {
  if (reference.value === null) return;
  const text = agentInstructions(
    reference.value,
    fromEditor ? { code: form.value.code, removeEnabled: form.value.removeEnabled } : null,
  );
  try {
    await navigator.clipboard.writeText(text);
    toast.success(
      "Agent instructions copied",
      "Paste them into a coding agent and write what the script should do below the ===.",
    );
  } catch {
    toast.warn("Could not reach the clipboard", "Allow clipboard access and try again.");
  }
}

async function copyUid(script: Script): Promise<void> {
  try {
    await navigator.clipboard.writeText(script.uid);
    toast.success("Id copied", script.uid);
  } catch {
    toast.warn("Could not reach the clipboard", "Select the id and copy it by hand.");
  }
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------

interface ScriptForm {
  name: string;
  intervalMinutes: number | null;
  enabled: boolean;
  removeEnabled: boolean;
  code: string;
}

const editorOpen = ref(false);
/** The script being edited. Null while a new one has not been saved yet. */
const editing = ref<Script | null>(null);
const form = ref<ScriptForm>({
  name: "",
  intervalMinutes: SCRIPT_INTERVAL_MINUTES_DEFAULT,
  enabled: false,
  removeEnabled: false,
  code: "",
});
const saving = ref(false);
const checking = ref(false);
/** What the last Check or Save came to. Cleared when the editor opens. */
const result = ref<ScriptCheck | null>(null);
/** One line above the result saying what happened to the script itself. */
const resultNote = ref("");
const resultRef = ref<HTMLElement | null>(null);

// The result renders under a tall code box, so on a laptop screen a save would
// otherwise look like it did nothing. Bring it into view each time it changes.
watch([result, resultNote], async () => {
  if (resultNote.value === "") {
    return;
  }
  await nextTick();
  resultRef.value?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
});
const codeRef = ref<HTMLTextAreaElement | null>(null);

// The interval is only shown, and so only required, while the script runs on
// a schedule. Off, a blank one falls back to what is stored.
const canSave = computed(
  () =>
    form.value.name.trim() !== "" &&
    form.value.code !== "" &&
    (!form.value.enabled || form.value.intervalMinutes !== null),
);

function openCreate(): void {
  editing.value = null;
  // Both switches start off: a new script does nothing until the admin has
  // read what its dry run would do.
  form.value = {
    name: "",
    intervalMinutes: SCRIPT_INTERVAL_MINUTES_DEFAULT,
    enabled: false,
    removeEnabled: false,
    code: reference.value?.template ?? "",
  };
  result.value = null;
  resultNote.value = "";
  editorOpen.value = true;
}

function openEdit(script: Script): void {
  editing.value = script;
  form.value = {
    name: script.name,
    intervalMinutes: script.intervalMinutes,
    enabled: script.enabled,
    removeEnabled: script.removeEnabled,
    code: script.code,
  };
  result.value = null;
  resultNote.value = "";
  editorOpen.value = true;
}

async function check(): Promise<void> {
  checking.value = true;
  try {
    result.value = await api.checkScript({
      code: form.value.code,
      ...(editing.value === null ? {} : { scriptId: editing.value.id }),
      removeEnabled: form.value.removeEnabled,
    });
    resultNote.value = "Checked only. Nothing was saved.";
  } catch (cause) {
    toast.failure("Could not check the script", cause);
  } finally {
    checking.value = false;
  }
}

async function save(): Promise<void> {
  if (!canSave.value) return;
  const intervalMinutes =
    form.value.intervalMinutes ?? editing.value?.intervalMinutes ?? SCRIPT_INTERVAL_MINUTES_DEFAULT;
  const body = {
    name: form.value.name.trim(),
    code: form.value.code,
    intervalMinutes,
    enabled: form.value.enabled,
    removeEnabled: form.value.removeEnabled,
  };
  saving.value = true;
  try {
    const creating = editing.value === null;
    const saved =
      editing.value === null
        ? await api.createScript(body)
        : await api.updateScript(editing.value.id, body);
    // From here on Save updates this script. Without this a second Save of a
    // new script would create it twice.
    editing.value = saved.script;
    result.value = saved.check;
    resultNote.value =
      saved.check === null
        ? "Saved. Neither the code nor Enable removing repos changed, so there is no new dry run."
        : "Saved. This is the dry run of what was saved.";
    toast.success(creating ? "Script created" : "Script saved");
    await load();
  } catch (cause) {
    const diagnostics = diagnosticsFromError(cause);
    if (diagnostics.length > 0) {
      result.value = { diagnostics, run: null };
      resultNote.value = "The script has errors, so it was not saved.";
    }
    toast.failure("Could not save the script", cause);
  } finally {
    saving.value = false;
  }
}

/** Tab indents instead of leaving the field. Shift+Tab still leaves it. */
function onTab(event: KeyboardEvent): void {
  const area = event.target as HTMLTextAreaElement;
  event.preventDefault();
  const next = insertIndent(form.value.code, area.selectionStart, area.selectionEnd);
  form.value.code = next.code;
  // The re-render puts the caret at the end, so it is restored afterwards.
  void nextTick(() => area.setSelectionRange(next.caret, next.caret));
}

function gotoDiagnostic(diagnostic: ScriptDiagnostic): void {
  const area = codeRef.value;
  if (area === null) return;
  const offset = caretOffset(form.value.code, diagnostic.line, diagnostic.column);
  area.focus();
  area.setSelectionRange(offset, offset);
}

// ---------------------------------------------------------------------------
// Run now, dry run
// ---------------------------------------------------------------------------

/** Ids with a run in flight: a run answers only when it has finished. */
const running = ref<Set<number>>(new Set());
const toRun = ref<Script | null>(null);
const ran = ref<{ script: Script; run: ScriptRun } | null>(null);

function setRunning(id: number, on: boolean): void {
  const next = new Set(running.value);
  if (on) next.add(id);
  else next.delete(id);
  running.value = next;
}

const runMessage = computed(() => {
  const script = toRun.value;
  if (script === null) return "";
  return script.removeEnabled
    ? `"${script.name}" runs now and its changes are applied. Enable removing repos is on, so this may delete repositories and their backup files. Use Dry run first to see what it would do.`
    : `"${script.name}" runs now and its changes are applied: it may add repositories and change the ones it added. It cannot remove any, because Enable removing repos is off.`;
});

async function run(script: Script, dryRun: boolean): Promise<void> {
  setRunning(script.id, true);
  try {
    const finished = await api.runScript(script.id, dryRun);
    ran.value = { script, run: finished };
    // Only this run's own confirmation: another script's may be open by now.
    if (!dryRun && toRun.value?.id === script.id) toRun.value = null;
    const failed = finished.applied?.failed.length ?? 0;
    if (finished.outcome === "error") {
      toast.warn(dryRun ? "The dry run failed" : "The run failed", script.name);
    } else if (failed > 0) {
      toast.warn("Run finished, but not everything was applied", `${failed} failed`);
    } else {
      toast.success(dryRun ? "Dry run finished" : "Run finished", script.name);
    }
    await load();
  } catch (cause) {
    toast.failure(dryRun ? "Could not start the dry run" : "Could not run the script", cause);
  } finally {
    setRunning(script.id, false);
  }
}

async function confirmRun(): Promise<void> {
  if (toRun.value !== null) await run(toRun.value, false);
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

const historyFor = ref<Script | null>(null);
const historyRows = ref<ScriptRun[]>([]);
const historyLoading = ref(false);
const historyError = ref<ApiClientError | null>(null);

async function loadHistory(): Promise<void> {
  const script = historyFor.value;
  if (script === null) return;
  historyLoading.value = true;
  try {
    historyRows.value = await api.listScriptRuns(script.id);
    historyError.value = null;
  } catch (cause) {
    historyError.value = normalizeError(cause);
  } finally {
    historyLoading.value = false;
  }
}

function openHistory(script: Script): void {
  historyFor.value = script;
  historyRows.value = [];
  void loadHistory();
}

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

const toDelete = ref<Script | null>(null);
const deleting = ref(false);

async function confirmDelete(): Promise<void> {
  const script = toDelete.value;
  if (script === null) return;
  deleting.value = true;
  try {
    await api.deleteScript(script.id);
    toast.success("Script deleted", "The repositories it added are kept.");
    toDelete.value = null;
    await load();
  } catch (cause) {
    toast.failure("Could not delete the script", cause);
  } finally {
    deleting.value = false;
  }
}

onMounted(() => void load());
</script>

<template>
  <section>
    <PageHeader
      title="Custom Scripts"
      description="Your own JavaScript decides what Amber backs up. A script runs on the server, in a sandbox, on a schedule, and returns the repositories to add, update and remove."
    >
      <template #actions>
        <Button
          label="Copy agent instructions"
          size="small"
          severity="secondary"
          :disabled="reference === null"
          title="Copy a brief that teaches a coding agent how to write an Amber script"
          @click="copyAgentInstructions(false)"
        />
        <Button
          label="New script"
          size="small"
          :disabled="reference === null"
          @click="openCreate"
        />
      </template>
    </PageHeader>

    <ErrorState :error="error" title="Could not load custom scripts" @retry="load" />

    <ListSkeleton v-if="loading && scripts.length === 0" :rows="3" label="Loading custom scripts" />

    <EmptyState
      v-else-if="scripts.length === 0 && error === null"
      icon="code"
      title="No custom scripts yet"
      description="A script is one exported function. It is handed the repositories it added and everything Amber backs up, and returns what to add, update and remove. Every save is type checked and dry run first, so you see what it would do before it does anything."
    >
      <Button label="Write a script" @click="openCreate" />
    </EmptyState>

    <div v-else-if="error === null" class="script-list">
      <article
        v-for="script in scripts"
        :key="script.id"
        class="amber-card script-card"
        :data-testid="`script-${script.id}`"
      >
        <header class="script-card__header">
          <div>
            <h2>{{ script.name }}</h2>
            <p class="amber-note">
              <span class="script-card__uid">
                <code class="mono" data-testid="script-uid">{{ script.uid }}</code>
                <Button
                  size="small"
                  severity="secondary"
                  text
                  :aria-label="`Copy the id of ${script.name}`"
                  :title="`Copy the id of ${script.name}`"
                  @click="copyUid(script)"
                >
                  <AppIcon name="copy" :size="13" />
                </Button>
              </span>
              <span data-testid="script-schedule">schedule: {{ scheduleLabel(script) }}</span>
              <Tag
                v-if="script.removeEnabled"
                value="may remove repos"
                severity="danger"
                data-testid="script-removes"
              />
            </p>
          </div>
          <div class="amber-row">
            <Button
              label="Run now"
              size="small"
              severity="secondary"
              :disabled="running.has(script.id)"
              @click="toRun = script"
            />
            <Button
              label="Dry run"
              size="small"
              severity="secondary"
              :loading="running.has(script.id) && toRun === null"
              :disabled="running.has(script.id)"
              @click="run(script, true)"
            />
            <Button
              label="History"
              size="small"
              severity="secondary"
              text
              @click="openHistory(script)"
            />
            <Button label="Edit" size="small" severity="secondary" text @click="openEdit(script)" />
            <Button label="Delete" size="small" severity="danger" text @click="toDelete = script" />
          </div>
        </header>

        <dl class="script-card__stats">
          <div>
            <dt>Repositories added</dt>
            <dd>{{ script.repoCount }}</dd>
          </div>
          <div>
            <dt>Last run</dt>
            <dd :title="absoluteTime(script.lastRunAt)">{{ relativeTime(script.lastRunAt) }}</dd>
          </div>
          <div>
            <dt>Next run</dt>
            <dd v-if="script.enabled" :title="absoluteTime(script.nextRunAt)">
              {{ relativeTime(script.nextRunAt) }}
            </dd>
            <dd v-else class="amber-muted">not scheduled</dd>
          </div>
        </dl>

        <p v-if="script.lastError" class="script-card__error" data-testid="script-last-error">
          <AppIcon name="alert" :size="15" />
          <span>{{ script.lastError }}</span>
        </p>
      </article>
    </div>

    <!-- Escape must not close this: it would throw the code away. -->
    <Dialog
      v-model:visible="editorOpen"
      modal
      maximizable
      :close-on-escape="false"
      :header="editing === null ? 'New script' : `Edit ${editing.name}`"
      :style="{ width: 'min(72rem, 96vw)' }"
    >
      <div class="amber-stack" data-testid="script-editor">
        <div class="script-form__top">
          <div class="amber-field script-form__name">
            <label for="script-name">Name</label>
            <InputText
              id="script-name"
              v-model="form.name"
              :maxlength="SCRIPT_NAME_MAX"
              autocomplete="off"
              placeholder="What this script is for"
            />
          </div>
          <div v-if="editing" class="amber-field">
            <span class="script-form__label">Id</span>
            <code class="mono script-form__uid">{{ editing.uid }}</code>
          </div>
        </div>

        <div class="script-form__schedule">
          <div class="amber-row">
            <ToggleSwitch v-model="form.enabled" input-id="script-enabled" />
            <label for="script-enabled">Run on a schedule</label>
          </div>
          <div v-if="form.enabled" class="amber-row">
            <label for="script-interval">every</label>
            <InputNumber
              v-model="form.intervalMinutes"
              input-id="script-interval"
              :min="1"
              :max="SCRIPT_INTERVAL_MINUTES_MAX"
              :use-grouping="false"
              suffix=" minutes"
            />
          </div>
        </div>

        <div>
          <div class="amber-row">
            <ToggleSwitch v-model="form.removeEnabled" input-id="script-remove-enabled" />
            <label for="script-remove-enabled">Enable removing repos</label>
          </div>
          <p class="amber-note script-form__warning" data-testid="script-remove-warning">
            When on, repositories this script lists under remove are deleted together with their
            backup files. A script can only remove repositories it added. When off, the remove list
            is ignored.
          </p>
        </div>

        <div class="amber-field">
          <label for="script-code">Code</label>
          <textarea
            id="script-code"
            ref="codeRef"
            v-model="form.code"
            class="script-form__code mono"
            spellcheck="false"
            autocomplete="off"
            autocapitalize="off"
            wrap="off"
            @keydown.tab.exact="onTab"
          ></textarea>
          <p class="amber-note">Tab inserts two spaces. Shift+Tab leaves the editor.</p>
        </div>

        <details v-if="reference" class="script-form__reference">
          <summary>What a script receives</summary>
          <p class="amber-note">
            Scripts run in a sandbox with internet access but no files, subprocesses or environment.
            They are stopped after {{ reference.timeoutSeconds }} seconds.
          </p>
          <pre class="mono" data-testid="script-types">{{ reference.types }}</pre>
        </details>

        <div v-if="resultNote !== ''" ref="resultRef" class="script-form__result">
          <p class="amber-note" role="status" data-testid="script-result-note">{{ resultNote }}</p>
          <ScriptRunResult
            v-if="result"
            :diagnostics="result.diagnostics"
            :run="result.run"
            @goto="gotoDiagnostic"
          />
        </div>
      </div>
      <template #footer>
        <Button
          label="Copy agent instructions"
          severity="secondary"
          text
          class="script-form__copy-agent"
          title="Copy a brief for a coding agent, with this script's code"
          @click="copyAgentInstructions(true)"
        />
        <Button label="Close" severity="secondary" text @click="editorOpen = false" />
        <Button
          label="Check"
          severity="secondary"
          :loading="checking"
          :disabled="form.code === '' || saving"
          @click="check"
        />
        <Button label="Save" :loading="saving" :disabled="!canSave || checking" @click="save" />
      </template>
    </Dialog>

    <Dialog
      :visible="ran !== null"
      modal
      :header="ran === null ? '' : `${ran.run.dryRun ? 'Dry run' : 'Run'} of ${ran.script.name}`"
      :style="{ width: 'min(52rem, 96vw)' }"
      @update:visible="ran = null"
    >
      <ScriptRunResult v-if="ran" :run="ran.run" />
      <template #footer>
        <Button label="Close" severity="secondary" text @click="ran = null" />
      </template>
    </Dialog>

    <Dialog
      :visible="historyFor !== null"
      modal
      :header="historyFor === null ? '' : `History of ${historyFor.name}`"
      :style="{ width: 'min(56rem, 96vw)' }"
      @update:visible="historyFor = null"
    >
      <div data-testid="script-history">
        <ErrorState :error="historyError" title="Could not load the history" @retry="loadHistory" />
        <ListSkeleton v-if="historyLoading" :rows="3" label="Loading the history" />
        <p v-else-if="historyRows.length === 0 && historyError === null" class="amber-muted">
          This script has not run yet.
        </p>
        <ul v-else-if="historyError === null" class="history">
          <!-- A run's id is null when it was never recorded, so the position stands in. -->
          <li v-for="(entry, index) in historyRows" :key="entry.id ?? `at-${index}`">
            <details>
              <summary>
                <span :title="absoluteTime(entry.startedAt)">{{
                  relativeTime(entry.startedAt)
                }}</span>
                <Tag
                  :value="TRIGGER_LABELS[entry.trigger]"
                  :severity="entry.dryRun ? 'info' : 'warn'"
                />
                <OutcomeBadge :outcome="entry.outcome" />
                <span class="amber-muted">{{ runSummary(entry) }}</span>
              </summary>
              <ScriptRunResult :run="entry" />
            </details>
          </li>
        </ul>
      </div>
      <template #footer>
        <Button label="Close" severity="secondary" text @click="historyFor = null" />
      </template>
    </Dialog>

    <ConfirmDialog
      :visible="toRun !== null"
      title="Run this script now?"
      :message="runMessage"
      confirm-label="Run now"
      :danger="toRun?.removeEnabled === true"
      :busy="toRun !== null && running.has(toRun.id)"
      @update:visible="toRun = null"
      @confirm="confirmRun"
    />

    <ConfirmDialog
      :visible="toDelete !== null"
      title="Delete this script?"
      :message="`${toDelete?.name ?? 'This script'} stops running and its history is deleted. Its repositories are kept (${repoCountLabel(toDelete?.repoCount ?? 0)}): they stay backed up and keep syncing as ordinary repositories.`"
      confirm-label="Delete"
      danger
      :busy="deleting"
      @update:visible="toDelete = null"
      @confirm="confirmDelete"
    />
  </section>
</template>

<style scoped>
.script-list {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.script-card__header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 1rem;
  flex-wrap: wrap;
}

.script-card__header h2 {
  margin: 0;
  font-size: 1rem;
}

.script-card__header .amber-note {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  flex-wrap: wrap;
}

.script-card__uid {
  display: inline-flex;
  align-items: center;
  gap: 0.1rem;
}

.script-card__stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr));
  gap: 0.6rem 1.25rem;
  margin: 1rem 0 0;
}

.script-card__stats dt {
  font-size: 0.72rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--p-text-muted-color);
}

.script-card__stats dd {
  margin: 0.1rem 0 0;
}

.script-card__error {
  display: flex;
  align-items: flex-start;
  gap: 0.4rem;
  margin: 0.9rem 0 0;
  padding: 0.55rem 0.7rem;
  border-radius: 8px;
  background: var(--amber-error-bg);
  color: var(--amber-error);
  font-size: 0.85rem;
  word-break: break-word;
  white-space: pre-wrap;
}

.script-form__top {
  display: flex;
  gap: 1rem;
  flex-wrap: wrap;
  align-items: flex-start;
}

.script-form__name {
  flex: 1;
  min-width: 14rem;
}

.script-form__schedule {
  display: flex;
  align-items: center;
  gap: 0.75rem 1rem;
  flex-wrap: wrap;
  min-height: 2.5rem;
}

.script-form__copy-agent {
  margin-right: auto;
}

.script-form__label {
  font-size: 0.82rem;
  color: var(--p-text-muted-color);
}

.script-form__uid {
  padding: 0.5rem 0;
}

.script-form__warning {
  margin-top: 0.4rem;
  color: var(--amber-warn);
}

.script-form__code {
  width: 100%;
  min-height: 26rem;
  height: 52vh;
  padding: 0.7rem 0.8rem;
  border-radius: 8px;
  border: 1px solid var(--p-form-field-border-color);
  background: var(--p-form-field-background);
  color: var(--p-form-field-color);
  font-size: 0.85rem;
  line-height: 1.5;
  tab-size: 2;
  resize: vertical;
  overflow: auto;
  white-space: pre;
}

.script-form__code:focus-visible {
  outline: 2px solid var(--p-primary-color);
  outline-offset: 1px;
}

.script-form__reference summary,
.history summary {
  cursor: pointer;
}

.script-form__reference pre {
  margin: 0.5rem 0 0;
  padding: 0.7rem 0.8rem;
  max-height: 24rem;
  overflow: auto;
  border: 1px solid var(--p-content-border-color);
  border-radius: 8px;
  font-size: 0.8rem;
  line-height: 1.5;
}

.script-form__result {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding-top: 0.75rem;
  border-top: 1px solid var(--p-content-border-color);
}

.history {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.history li {
  padding: 0.5rem 0.7rem;
  border: 1px solid var(--p-content-border-color);
  border-radius: 8px;
}

.history summary > * {
  margin-left: 0.5rem;
  vertical-align: middle;
}

.history details[open] summary {
  margin-bottom: 0.6rem;
}
</style>
