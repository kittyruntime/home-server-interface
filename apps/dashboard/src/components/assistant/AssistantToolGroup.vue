<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue'
import { CheckIcon, ChevronRightIcon, CircleAlertIcon, LoaderCircleIcon, WrenchIcon } from '@lucide/vue'

// The tools the assistant ran in a row, folded into one line: while they run
// it walks through its steps at a pace one can read, once done it shows how
// many it used. A click unfolds the list.

export interface ToolCall { id: string; name: string; args: string; ok: boolean | null }

const props = defineProps<{
  tools: ToolCall[]
  /** The turn is still running and this is its latest block. */
  active: boolean
  /** The turn is still running (a tool without result is still working). */
  streaming: boolean
}>()

const { t, te } = useI18n()
const open = ref(false)
const panelId = useId()

/** What the tool does, in the interface language; its name when unknown. */
function toolLabel(name: string): string {
  const key = `assistant.tools.${name}`
  return te(key) ? t(key) : name
}

/** The tool's main argument, shown next to its name. */
function toolTarget(args: string): string {
  try {
    const a = JSON.parse(args) as Record<string, unknown>
    const v = a.path ?? a.name ?? a.query ?? a.op ?? (Array.isArray(a.paths) ? a.paths.join(', ') : undefined)
    return typeof v === 'string' ? v : ''
  } catch { return '' }
}

const failed = computed(() => props.tools.filter(c => c.ok === false).length)

// The step on the line. Tools often come in bursts faster than one can read:
// the line moves on by one step at a time, staying on each a moment, and
// hurries when it falls far behind. It stays on the last step until the next.
const STEP_MS = 900
const HURRIED_MS = 300
// A group already under way when the chat opens starts at its latest step.
const shown = ref(props.tools.length - 1)
let shownAt = Date.now()
let timer: ReturnType<typeof setTimeout> | undefined

function schedule() {
  const behind = props.tools.length - 1 - shown.value
  if (timer || behind <= 0) return
  const wait = Math.max(0, (behind > 4 ? HURRIED_MS : STEP_MS) - (Date.now() - shownAt))
  timer = setTimeout(() => {
    timer = undefined
    shown.value++
    shownAt = Date.now()
    schedule()
  }, wait)
}
watch(() => props.tools.length, schedule, { immediate: true })
onBeforeUnmount(() => clearTimeout(timer))

const now = computed(() => {
  const call = props.tools[Math.min(shown.value, props.tools.length - 1)]!
  return { key: call.id, label: toolLabel(call.name), target: toolTarget(call.args) }
})
</script>

<template>
  <div class="text-xs text-base-content/70">
    <button
      type="button"
      class="group/tools -mx-1.5 flex max-w-full items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-base-200/70 hover:text-base-content focus-visible:outline-2 focus-visible:outline-primary"
      :aria-expanded="open" :aria-controls="panelId"
      @click="open = !open"
    >
      <span class="relative grid size-3.5 shrink-0 place-items-center">
        <Transition name="ui-fade" mode="out-in">
          <LoaderCircleIcon v-if="active" class="size-3.5 animate-spin" aria-hidden="true" />
          <CircleAlertIcon v-else-if="failed" class="size-3.5 text-error" aria-hidden="true" />
          <CheckIcon v-else class="size-3.5 text-success" aria-hidden="true" />
        </Transition>
      </span>
      <span class="relative min-w-0 overflow-hidden">
        <Transition name="tool-line" mode="out-in">
          <span v-if="active" :key="now.key" class="flex min-w-0 items-center gap-2">
            <span class="pulse-label shrink-0">{{ now.label }}</span>
            <span v-if="now.target" class="min-w-0 truncate font-mono" :title="now.target">{{ now.target }}</span>
          </span>
          <span v-else key="summary" class="block truncate">
            {{ t('assistant.toolsUsed', tools.length) }}<template v-if="failed"> · <span class="text-error">{{ t('assistant.toolsFailed', failed) }}</span></template>
          </span>
        </Transition>
      </span>
      <span v-if="active && tools.length > 1" class="shrink-0 tabular-nums text-base-content/50">{{ Math.min(shown, tools.length - 1) + 1 }}/{{ tools.length }}</span>
      <ChevronRightIcon
        class="size-3.5 shrink-0 opacity-60 transition-transform duration-(--dur-base) ease-(--ease-out) group-hover/tools:opacity-100"
        :class="open && 'rotate-90'" aria-hidden="true"
      />
    </button>

    <!-- Unfolds to its height: the row track goes from 0fr to 1fr. -->
    <div
      :id="panelId"
      class="grid transition-[grid-template-rows,opacity] duration-(--dur-slow) ease-(--ease-out)"
      :class="open ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'"
      :inert="!open"
    >
      <ul class="min-h-0 overflow-hidden">
        <li v-for="call in tools" :key="call.id" class="ml-[0.4375rem] flex items-center gap-2 border-l border-base-content/15 py-0.5 pl-3 first:mt-1">
          <LoaderCircleIcon v-if="call.ok === null && streaming" class="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
          <CheckIcon v-else-if="call.ok !== false" class="size-3.5 shrink-0 text-success" aria-hidden="true" />
          <CircleAlertIcon v-else class="size-3.5 shrink-0 text-error" aria-hidden="true" />
          <WrenchIcon class="size-3 shrink-0" aria-hidden="true" />
          <span class="shrink-0" :title="call.name">{{ toolLabel(call.name) }}</span>
          <span v-if="toolTarget(call.args)" class="min-w-0 truncate font-mono" :title="toolTarget(call.args)">{{ toolTarget(call.args) }}</span>
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
/* The line at work slides up as the next tool takes its place. */
.tool-line-enter-active,
.tool-line-leave-active {
  transition:
    opacity var(--dur-base) var(--ease-out),
    transform var(--dur-base) var(--ease-out);
}
.tool-line-enter-from { opacity: 0; transform: translateY(0.4rem); }
.tool-line-leave-to { opacity: 0; transform: translateY(-0.4rem); }

/* The label breathes while the assistant works. */
.pulse-label { animation: breathe 1.6s ease-in-out infinite; }
@keyframes breathe {
  50% { opacity: 0.55; }
}
@media (prefers-reduced-motion: reduce) {
  .pulse-label { animation: none; }
}
</style>
