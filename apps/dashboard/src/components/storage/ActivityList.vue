<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import { ref, watch } from 'vue'
import { trpc } from '../../lib/trpc'
import LoadingState from '../ui/LoadingState.vue'
import { planText } from '../../lib/plan-text'
import { actionLabel } from '../../lib/audit-labels'
import { dateFormat } from '../../lib/intl-cache'

const { t } = useI18n()

// Recent operations on one storage object (#40), from the audit log.
const props = defineProps<{ targets: string[]; arrays?: string[] }>()

type Entry = Awaited<ReturnType<typeof trpc.storage.activity.query>>[number]
const entries = ref<Entry[]>([])
const loading = ref(true)
const error   = ref('')
const open    = ref<Set<string>>(new Set())

const OP_LABELS: Record<string, string> = {
  'format': t('texts.formatADisk'), 'mount': t('texts.mount'), 'umount': t('texts.unmount'),
  'part.init': t('texts.newPartitionTable'), 'part.create': t('texts.createPartition'), 'part.delete': t('texts.deletePartition'),
  'pv.create': t('texts.createPhysicalVolume'), 'vg.create': t('texts.createVolumeGroup'), 'lv.create': t('texts.createLogicalVolume'),
  'lv.remove': t('texts.removeLogicalVolume'), 'vg.remove': t('texts.removeVolumeGroup'),
  'raid.create': t('texts.createRaidArray'), 'raid.stop': t('texts.stopRaidArray'), 'raid.fail': t('texts.markDiskAsFailed'),
  'raid.remove': t('texts.removeDiskFromArray'), 'raid.add': t('texts.addDiskToArray'),
  'import.assemble': t('texts.importArray'), 'import.activate': t('texts.importVolumeGroup'),
}
function label(e: Entry): string {
  if (e.op) return OP_LABELS[e.op] ?? e.op
  return actionLabel(e.action)
}
const when = (iso: string) => dateFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))

async function load() {
  loading.value = true
  error.value = ''
  try {
    entries.value = props.targets.length ? await trpc.storage.activity.query({ targets: props.targets.slice(0, 20), arrays: props.arrays }) : []
  } catch (e) {
    error.value = e instanceof Error ? e.message : t('texts.couldNotReadTheActivity')
  } finally {
    loading.value = false
  }
}
watch(() => props.targets.join('\n'), load, { immediate: true })

function toggle(id: string) {
  const s = new Set(open.value)
  if (s.has(id)) s.delete(id)
  else s.add(id)
  open.value = s
}
</script>

<template>
  <div>
    <LoadingState v-if="loading" variant="compact" />
    <p v-else-if="error" role="alert" class="status-text text-error"><span class="status-tag">[ERR]</span> {{ error }}</p>
    <p v-else-if="!entries.length" class="text-sm text-base-content/70">{{ t('ui.storage.ActivityList.noRecordedOperationYet') }}</p>
    <ol v-else class="divide-y divide-base-300 rounded-xl border border-base-300 bg-base-100">
      <li v-for="e in entries" :key="e.id" class="px-4 py-2.5">
        <div class="flex items-center gap-3 text-sm">
          <span class="w-1.5 h-1.5 rounded-full shrink-0" :class="e.success ? 'bg-success' : 'bg-error'" />
          <span class="flex-1 min-w-0 truncate text-base-content">{{ label(e) }}</span>
          <span class="text-xs text-base-content/70 shrink-0">{{ e.user ?? t('texts.system2') }} · {{ when(e.at) }}</span>
        </div>
        <Button variant="link" v-if="e.steps?.length" class="h-auto p-0 mt-1 ml-4.5 text-base-content/70 hover:text-base-content" :aria-expanded="open.has(e.id)" @click="toggle(e.id)">
          {{ open.has(e.id) ? t('texts.hideSteps') : t('texts.steps', { n: e.steps.length }, e.steps.length) }}
        </Button>
        <ol v-if="open.has(e.id)" class="mt-1.5 ml-4.5 space-y-1">
          <li v-for="(s, i) in e.steps" :key="i" class="flex items-start gap-2 text-xs">
            <span class="tabular-nums text-base-content/70 w-4 text-right shrink-0">{{ i + 1 }}</span>
            <span class="flex-1 text-base-content/80">{{ planText(s.summary) }}</span>
            <span class="shrink-0" :class="s.status === 'failed' ? 'text-error' : s.status === 'done' || s.status === 'started' ? 'text-base-content/70' : 'text-warning'">{{ s.status }}</span>
          </li>
        </ol>
      </li>
    </ol>
  </div>
</template>
