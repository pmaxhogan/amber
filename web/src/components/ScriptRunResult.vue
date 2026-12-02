<script setup lang="ts">
import { computed } from "vue";
import type { ScriptDiagnostic, ScriptForkSync, ScriptRun } from "@amber/shared";
import { absoluteTime, formatDuration, humanBytes, pluralize } from "../lib/format.ts";
import {
  formatScriptChange,
  formatScriptValue,
  planChangesNothing,
  removeIgnoredNotice,
  TRIGGER_LABELS,
} from "../lib/scripts.ts";
import AppIcon from "./AppIcon.vue";
import OutcomeBadge from "./OutcomeBadge.vue";

/**
 * What a check or a run of a custom script came to: the type errors, or the
 * plan, what was applied and what the script logged. One component for the
 * editor, "Run now", "Dry run" and every history entry, so a dry run and a
 * real run can never be told apart by layout alone: the heading says which.
 *
 * Everything here came from a script or from the forge it talked to, so it is
 * all interpolated as text.
 */
const props = withDefaults(
  defineProps<{ run?: ScriptRun | null; diagnostics?: ScriptDiagnostic[] }>(),
  { run: null, diagnostics: () => [] },
);

defineEmits<{ goto: [ScriptDiagnostic] }>();

const dry = computed(() => props.run?.dryRun === true);
const plan = computed(() => props.run?.plan ?? null);
const applied = computed(() => props.run?.applied ?? null);

const heading = computed(() => {
  if (props.run === null) return "";
  if (dry.value) return "Dry run: nothing was changed. This is what a run would do.";
  if (props.run.outcome !== "success") return "Real run: it failed, so nothing was changed.";
  return (applied.value?.failed.length ?? 0) > 0
    ? "Real run: changes were applied, but some failed. See Failed below."
    : "Real run: the changes below were applied.";
});

/** "Would add" under a dry run, "Add" under a real one. */
function verb(action: string): string {
  return dry.value ? `Would ${action}` : action.charAt(0).toUpperCase() + action.slice(1);
}

const appliedSummary = computed(() => {
  const done = applied.value;
  if (done === null) return "";
  return `${done.added} added, ${done.updated} updated, ${done.removed} removed, ${done.failed.length} failed.`;
});

/** "fork backup on, every 60 min, up to 50 forks", from a planned add's forkSync. */
function forkSyncText(forkSync: ScriptForkSync): string {
  const parts = ["fork backup on"];
  if (forkSync.intervalMinutes !== undefined) {
    parts.push(`every ${String(forkSync.intervalMinutes)} min`);
  }
  if (forkSync.maxForks !== undefined) {
    parts.push(`up to ${pluralize(forkSync.maxForks, "fork")}`);
  }
  return parts.join(", ");
}

function settingsText(settings: Record<string, unknown>): string {
  return Object.entries(settings)
    .map(([key, value]) => `${key}: ${formatScriptValue(value)}`)
    .join(", ");
}
</script>

<template>
  <div class="script-result" data-testid="script-result">
    <template v-if="diagnostics.length > 0">
      <p class="script-result__heading script-result__heading--error" role="alert">
        <AppIcon name="alert" :size="15" />
        <span>{{ pluralize(diagnostics.length, "error") }} in the script. Nothing was run.</span>
      </p>
      <ul class="script-result__diagnostics" data-testid="script-diagnostics">
        <li v-for="(diagnostic, index) in diagnostics" :key="index">
          <button
            type="button"
            class="script-result__diagnostic"
            @click="$emit('goto', diagnostic)"
          >
            <span class="mono">{{ diagnostic.line }}:{{ diagnostic.column }}</span>
            <span>{{ diagnostic.message }}</span>
          </button>
        </li>
      </ul>
    </template>

    <template v-else-if="run">
      <p
        class="script-result__heading"
        :class="dry ? 'script-result__heading--dry' : 'script-result__heading--real'"
        data-testid="script-result-heading"
      >
        {{ heading }}
      </p>
      <p class="amber-note script-result__meta">
        <OutcomeBadge :outcome="run.outcome" />
        <span>{{ TRIGGER_LABELS[run.trigger] }}</span>
        <span>{{ absoluteTime(run.startedAt) }}</span>
        <span>took {{ formatDuration(run.finishedAt - run.startedAt) }}</span>
      </p>

      <pre v-if="run.error" class="script-result__error" data-testid="script-error">{{
        run.error
      }}</pre>

      <p v-if="applied" class="script-result__applied" role="status" data-testid="script-applied">
        {{ appliedSummary }}
      </p>
      <section v-if="applied && applied.failed.length > 0" data-testid="script-failed">
        <h3>Failed ({{ applied.failed.length }})</h3>
        <ul>
          <li v-for="(entry, index) in applied.failed" :key="index">
            <span class="mono">{{ entry.ref }}</span>
            <span class="amber-muted"> - {{ entry.reason }}</span>
          </li>
        </ul>
      </section>

      <template v-if="plan">
        <p
          v-if="planChangesNothing(plan)"
          class="script-result__nothing"
          data-testid="script-nothing"
        >
          {{ dry ? "The script would change nothing." : "The script changed nothing." }}
        </p>

        <section v-if="plan.add.length > 0" data-testid="script-add">
          <h3>{{ verb("add") }} ({{ plan.add.length }})</h3>
          <ul>
            <li v-for="(entry, index) in plan.add" :key="index">
              <span class="mono">{{ entry.url }}</span>
              <span v-if="entry.paused" class="amber-muted"> - paused</span>
              <span v-if="Object.keys(entry.settings).length > 0" class="amber-muted">
                - {{ settingsText(entry.settings) }}</span
              >
              <span v-if="entry.forkSync" class="amber-muted" data-testid="script-add-fork-sync">
                - {{ forkSyncText(entry.forkSync) }}</span
              >
            </li>
          </ul>
        </section>

        <section v-if="plan.update.length > 0" data-testid="script-update">
          <h3>{{ verb("update") }} ({{ plan.update.length }})</h3>
          <ul>
            <li v-for="entry in plan.update" :key="entry.repoId">
              <span class="mono">{{ entry.url }}</span>
              <ul class="script-result__changes">
                <li v-for="(change, index) in entry.changes" :key="index" class="mono">
                  {{ formatScriptChange(change) }}
                </li>
              </ul>
            </li>
          </ul>
        </section>

        <section v-if="plan.remove.length > 0" data-testid="script-remove">
          <h3 class="script-result__danger">
            {{ verb("remove") }} ({{ plan.remove.length }}), backup files included
          </h3>
          <ul>
            <li v-for="entry in plan.remove" :key="entry.repoId">
              <span class="mono">{{ entry.url }}</span>
              <span class="amber-muted"> - {{ humanBytes(entry.diskUsageBytes) }}</span>
            </li>
          </ul>
        </section>

        <p v-if="plan.unchanged > 0" class="amber-note" data-testid="script-unchanged">
          {{ pluralize(plan.unchanged, "repository", "repositories") }} already as the script wants
          {{ plan.unchanged === 1 ? "it" : "them" }}.
        </p>

        <p
          v-if="plan.removeIgnored > 0"
          class="script-result__notice"
          role="status"
          data-testid="script-remove-ignored"
        >
          <AppIcon name="alert" :size="15" />
          <span>{{ removeIgnoredNotice(plan.removeIgnored) }}</span>
        </p>

        <section v-if="plan.skipped.length > 0" data-testid="script-skipped">
          <h3>Skipped ({{ plan.skipped.length }})</h3>
          <ul>
            <li v-for="(entry, index) in plan.skipped" :key="index">
              <span class="mono">{{ entry.ref }}</span>
              <span class="amber-muted"> - {{ entry.reason }}</span>
            </li>
          </ul>
        </section>
      </template>
      <p v-else-if="run.outcome === 'success'" class="amber-note" data-testid="script-no-plan">
        The details of this run were not kept.
      </p>

      <details v-if="run.logs !== '' || run.logsTruncated" class="script-result__logs">
        <summary>Console output</summary>
        <pre data-testid="script-logs">{{ run.logs }}</pre>
        <p v-if="run.logsTruncated" class="amber-note" data-testid="script-logs-truncated">
          The output was truncated: the script wrote more than amber keeps.
        </p>
      </details>
    </template>
  </div>
</template>

<style scoped>
.script-result {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
  font-size: 0.88rem;
}

.script-result__heading {
  display: flex;
  align-items: flex-start;
  gap: 0.4rem;
  margin: 0;
  padding: 0.55rem 0.7rem;
  border-radius: 8px;
  font-weight: 600;
}

.script-result__heading--dry {
  background: var(--amber-info-bg);
  color: var(--amber-info);
}

.script-result__heading--real {
  background: var(--amber-warn-bg);
  color: var(--amber-warn);
}

.script-result__heading--error {
  background: var(--amber-error-bg);
  color: var(--amber-error);
}

.script-result__meta {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  flex-wrap: wrap;
  margin: 0;
}

.script-result h3 {
  margin: 0 0 0.25rem;
  font-size: 0.72rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--p-text-muted-color);
}

.script-result h3.script-result__danger {
  color: var(--amber-error);
}

.script-result ul {
  margin: 0;
  padding-left: 1.1rem;
  line-height: 1.6;
  word-break: break-word;
}

.script-result__changes {
  font-size: 0.82rem;
}

.script-result__nothing,
.script-result__applied {
  margin: 0;
}

.script-result__notice {
  display: flex;
  align-items: flex-start;
  gap: 0.4rem;
  margin: 0;
  padding: 0.5rem 0.7rem;
  border-radius: 8px;
  background: var(--amber-warn-bg);
  color: var(--amber-warn);
}

.script-result__diagnostics {
  list-style: none;
  padding-left: 0 !important;
}

.script-result__diagnostic {
  display: flex;
  gap: 0.6rem;
  width: 100%;
  padding: 0.25rem 0.4rem;
  border: 0;
  border-radius: 6px;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.script-result__diagnostic:hover {
  background: var(--p-content-hover-background);
}

.script-result__diagnostic:focus-visible {
  outline: 2px solid var(--p-primary-color);
  outline-offset: 1px;
}

.script-result__diagnostic .mono {
  flex: none;
  color: var(--amber-error);
}

.script-result pre {
  margin: 0;
  padding: 0.6rem 0.7rem;
  max-height: 18rem;
  overflow: auto;
  border: 1px solid var(--p-content-border-color);
  border-radius: 8px;
  font-family: ui-monospace, "SFMono-Regular", "Cascadia Mono", Menlo, monospace;
  font-size: 0.8rem;
  white-space: pre-wrap;
  word-break: break-word;
}

.script-result pre.script-result__error {
  border-color: var(--amber-error);
  background: var(--amber-error-bg);
  color: var(--amber-error);
}

.script-result__logs summary {
  cursor: pointer;
  color: var(--p-text-muted-color);
  margin-bottom: 0.4rem;
}
</style>
