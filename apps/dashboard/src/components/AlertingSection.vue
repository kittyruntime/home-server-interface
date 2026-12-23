<script setup lang="ts">
import { computed, onMounted, ref, type Component } from 'vue'
import { useI18n } from 'vue-i18n'
import { CpuIcon, EthernetPortIcon, HardDriveIcon, MemoryStickIcon, ThermometerIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Switch } from '@/components/ui/switch'
import LoadingState from './ui/LoadingState.vue'
import ErrorState from './ui/ErrorState.vue'
import Tip from './ui/Tip.vue'
import { trpc } from '../lib/trpc'
import { usePoll } from '../lib/poll'
import { useDesktop } from '../lib/desktop'
import { useToast } from '../lib/toast'
import { DURATIONS, fmtReading, lasts, levelNow, maxOf, problemOf, toLimits, toRows, UNIT, type Limit, type LimitRow, type Metric } from '../lib/alert-limits'

// Limits on the server's readings, one line each. Off, a line is only its
// name and what it reads now; on, it shows its levels.
const { t } = useI18n()
const toast = useToast()
const { openApp } = useDesktop()

const ICON: Record<Metric, Component> = {
  cpu: CpuIcon, memory: MemoryStickIcon, cpuTemp: ThermometerIcon, network: EthernetPortIcon, diskUsage: HardDriveIcon, diskTemp: ThermometerIcon,
}

const loading = ref(true)
const loadError = ref('')
const error = ref('')
const saving = ref(false)
const saved = ref<Limit[]>([])
const rows = ref<LimitRow[]>([])
const readings = ref<Partial<Record<Metric, { target: string; value: number } | null>>>({})

const limits = computed(() => toLimits(rows.value))
const changed = computed(() => JSON.stringify(limits.value) !== JSON.stringify(toLimits(toRows(saved.value))))
const invalid = computed(() => rows.value.some(problemOf))

function show(l: Limit[]) {
  saved.value = l
  rows.value = toRows(l)
  error.value = ''
}

async function load() {
  loading.value = true
  loadError.value = ''
  try { show(await trpc.alert.limits.query()) } catch (e) {
    loadError.value = e instanceof Error && e.message ? e.message : t('limits.loadFailed')
  } finally { loading.value = false }
}
onMounted(load)
usePoll(async () => { readings.value = await trpc.alert.readings.query() }, 60_000)

async function save() {
  if (invalid.value) return
  saving.value = true
  error.value = ''
  try {
    show(await trpc.alert.setLimits.mutate(limits.value))
    toast.success(t('limits.saved'))
  } catch (e) {
    error.value = e instanceof Error && e.message ? e.message : t('limits.saveFailed')
  } finally { saving.value = false }
}

const TONE = { critical: 'text-error font-medium', warning: 'text-warning font-medium' }
const tone = (r: LimitRow) => TONE[levelNow(readings.value[r.metric]?.value, r) as 'warning'] ?? 'text-base-content/70'
const level = (v: string | number | undefined) => (v === '' || v === undefined || Number.isNaN(Number(v)) ? '' : Number(v))
</script>

<template>
  <div class="@container">
    <h2 class="mb-1 text-lg font-semibold text-base-content">{{ t('limits.title') }}</h2>
    <p class="mb-6 max-w-2xl text-sm text-base-content/70">
      {{ t('limits.intro') }}
      <Button variant="link" class="h-auto p-0 hover:text-base-content" @click="openApp('settings', 'notifications')">{{ t('limits.notifications') }}</Button>
    </p>

    <LoadingState v-if="loading" />
    <ErrorState v-else-if="loadError" :message="loadError" :retry-label="t('common.retry')" @retry="load" />

    <form v-else novalidate @submit.prevent="save">
      <Card class="block gap-0 overflow-hidden py-0">
        <div class="cols hidden border-b border-base-300 px-4 py-2.5 text-xs text-base-content/60 @2xl:grid" aria-hidden="true">
          <span>{{ t('limits.metric') }}</span><span>{{ t('limits.now') }}</span><span>{{ t('limits.warning') }}</span><span>{{ t('limits.critical') }}</span><span>{{ t('limits.during') }}</span><span />
        </div>
        <fieldset v-for="r in rows" :key="r.metric" class="border-b border-base-300 px-4 py-3 last:border-b-0">
          <legend class="sr-only">{{ t(`limits.name.${r.metric}`) }}</legend>
          <div class="cols grid items-center gap-y-3">
            <div class="name flex min-w-0 items-center gap-3">
              <component :is="ICON[r.metric]" class="size-4 shrink-0" :class="r.on ? 'text-base-content' : 'text-base-content/50'" aria-hidden="true" />
              <span class="min-w-0">
                <span :id="`limit-${r.metric}`" class="block text-sm text-base-content">{{ t(`limits.name.${r.metric}`) }}</span>
                <span v-if="r.on" class="block text-2xs text-base-content/60">{{ t(`limits.hint.${r.metric}`) }}</span>
              </span>
            </div>
            <Tip :text="readings[r.metric] && r.metric !== 'cpu' && r.metric !== 'memory' && r.metric !== 'cpuTemp' ? readings[r.metric]!.target : undefined">
              <span class="now whitespace-nowrap text-sm tabular-nums" :class="tone(r)">{{ readings[r.metric] ? fmtReading(readings[r.metric]!.value, r.metric) : '-' }}</span>
            </Tip>
            <template v-if="r.on">
              <label v-for="l in (['warning', 'critical'] as const)" :key="l" class="level flex min-w-0 flex-col gap-1">
                <span class="text-2xs text-base-content/60 @2xl:sr-only">{{ t(`limits.${l}`) }}</span>
                <span class="flex items-center gap-1.5">
                  <Input :model-value="r[l]" type="number" inputmode="decimal" min="1" :max="maxOf(r.metric)" :placeholder="t('limits.none')" class="w-20 tabular-nums" :aria-invalid="!!problemOf(r)"
                    @update:model-value="v => { r[l] = level(v) }" />
                  <span class="text-xs text-base-content/60">{{ UNIT[r.metric] }}</span>
                </span>
              </label>
              <label v-if="lasts(r.metric)" class="during flex min-w-0 flex-col gap-1">
                <span class="text-2xs text-base-content/60 @2xl:sr-only">{{ t('limits.during') }}</span>
                <NativeSelect v-model.number="r.minutes" wrapper-class="w-24">
                  <NativeSelectOption v-for="m in DURATIONS" :key="m" :value="m">{{ t('limits.minutes', { n: m }) }}</NativeSelectOption>
                </NativeSelect>
              </label>
            </template>
            <Switch v-model="r.on" class="switch-cell justify-self-end" :aria-labelledby="`limit-${r.metric}`" />
          </div>
          <p v-if="problemOf(r)" role="alert" class="mt-2 text-xs text-error">{{ t(`limits.problem.${problemOf(r)}`, { max: `${maxOf(r.metric)} ${UNIT[r.metric]}` }) }}</p>
        </fieldset>
      </Card>

      <p v-if="error" role="alert" class="mt-4 text-sm text-error">{{ error }}</p>
      <div v-if="changed" class="mt-4 flex items-center gap-2">
        <Button type="submit" :disabled="invalid || saving">{{ t('common.save') }}</Button>
        <Button type="button" variant="ghost" :disabled="saving" @click="show(saved)">{{ t('limits.discard') }}</Button>
      </div>
    </form>
  </div>
</template>

<style scoped>
/* Narrow: the name, its reading and the switch on a line, the levels below. */
.cols { grid-template-columns: repeat(3, minmax(0, auto)) 1fr auto; column-gap: 0.75rem; }
.name { grid-column: 1 / span 3; }
.now { grid-column: 4; justify-self: end; }
.switch-cell { grid-column: 5; grid-row: 1; }
.level, .during { grid-row: 2; }
.during { grid-column: 3 / span 3; }

@container (min-width: 42rem) {
  .cols { grid-template-columns: minmax(0, 1fr) 6rem 8rem 8rem 6.5rem 2.5rem; column-gap: 1rem; }
  .name, .now, .during, .switch-cell { grid-column: auto; grid-row: 1; }
  .level { grid-row: 1; }
  .now { justify-self: start; }
  .switch-cell { grid-column: 6; }
}
</style>
