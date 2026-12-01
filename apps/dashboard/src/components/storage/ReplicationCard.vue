<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { trpc } from '../../lib/trpc'
import { applyPlanned } from '../../lib/plan'
import { randomId } from '../../lib/uuid'
import { formatDateTime } from '../../lib/format-date'

// ZFS replication: a dataset copied to another pool of this server or to a
// ZFS server over SSH, on a schedule, the copies kept on the target.
const props = defineProps<{ datasets: string[] }>()
const { t } = useI18n()

type Data = Awaited<ReturnType<typeof trpc.storage.zfs.replication.query>>
type Rule = Data['rules'][number]
const data = ref<Data | null>(null)
const error = ref('')
const editing = ref<Rule | null>(null)
const busy = ref(false)

async function load() {
  try { data.value = await trpc.storage.zfs.replication.query() } catch (e) { error.value = e instanceof Error ? e.message : String(e) }
}
let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  void load()
  // A run in progress updates on its own.
  timer = setInterval(() => { if (Object.values(data.value?.state ?? {}).some(s => s.status === 'running')) void load() }, 5000)
})
onUnmounted(() => clearInterval(timer))

function blank(): Rule {
  return { id: randomId(), source: props.datasets[0] ?? '', recursive: false, every: 'daily', keep: 7, enabled: true,
    target: { kind: 'local', dataset: '', host: '', port: 22, user: 'root', keyPath: '/root/.ssh/hsi_replication' } }
}

const invalid = computed(() => !editing.value?.source || !/^[A-Za-z0-9_.:-]+\/[A-Za-z0-9_.:/-]+$/.test(editing.value.target.dataset)
  || (editing.value.target.kind === 'ssh' && (!editing.value.target.host || !editing.value.target.user || !editing.value.target.keyPath)))

async function save() {
  const r = editing.value
  if (!r) return
  error.value = ''
  busy.value = true
  const target = r.target.kind === 'local' ? { kind: 'local' as const, dataset: r.target.dataset.trim() }
    : { ...r.target, dataset: r.target.dataset.trim(), host: r.target.host?.trim() }
  try {
    await applyPlanned('zfs.replication.save', { ...r, target }, { title: t('replication.planTitle', { source: r.source }), actionLabel: t('replication.save') })
    editing.value = null
    await load()
  } catch (e) {
    if (e instanceof Error && e.message) error.value = e.message
  } finally { busy.value = false }
}

async function remove(r: Rule) {
  try {
    await applyPlanned('zfs.replication.remove', { id: r.id }, { title: t('replication.removeTitle', { source: r.source }), actionLabel: t('replication.remove'), danger: true })
    await load()
  } catch (e) { if (e instanceof Error && e.message) error.value = e.message }
}

async function runNow(r: Rule) {
  error.value = ''
  try {
    await trpc.storage.zfs.replicationRun.mutate({ id: r.id })
    await load()
  } catch (e) { error.value = e instanceof Error ? e.message : String(e) }
}

const where = (r: Rule) => r.target.kind === 'ssh' ? `${r.target.user}@${r.target.host}:${r.target.dataset}` : r.target.dataset
</script>

<template>
  <Card class="mb-4 block gap-0 py-0 p-4">
    <div class="flex flex-wrap items-start gap-3">
      <div class="min-w-0 flex-1">
        <h3 class="text-sm font-semibold text-base-content">{{ t('replication.heading') }}</h3>
        <p class="mt-0.5 text-xs text-base-content/70">{{ t('replication.hint') }}</p>
      </div>
      <Button v-if="!editing" variant="outline" size="xs" :disabled="!datasets.length" @click="editing = blank()">{{ t('replication.add') }}</Button>
    </div>

    <ul v-if="data?.rules.length" class="mt-3 divide-y divide-base-300 rounded-field border border-base-300">
      <li v-for="r in data.rules" :key="r.id" class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
        <span class="min-w-0 basis-full break-all font-mono text-xs @3xl/content:basis-auto @3xl/content:flex-1">{{ r.source }} → {{ where(r) }}</span>
        <span class="text-xs text-base-content/70">{{ t(`replication.every.${r.every}`) }} · {{ t('replication.keeps', { n: r.keep }) }}</span>
        <span class="text-xs" :class="data.state[r.id]?.status === 'error' ? 'text-error' : data.state[r.id]?.status === 'running' ? 'text-info' : 'text-base-content/70'">
          <template v-if="data.state[r.id]?.status === 'running'">{{ t('replication.running') }}</template>
          <template v-else-if="data.state[r.id]?.status === 'error'">{{ t('replication.failed', { message: data.state[r.id]?.message }) }}</template>
          <template v-else-if="data.state[r.id]?.lastSuccess">{{ t('replication.last', { date: formatDateTime(data.state[r.id]!.lastSuccess!) }) }}</template>
          <template v-else>{{ t('replication.never') }}</template>
        </span>
        <span class="ml-auto flex gap-1">
          <Button variant="ghost" size="xs" :disabled="data.state[r.id]?.status === 'running'" @click="runNow(r)">{{ t('replication.runNow') }}</Button>
          <Button variant="ghost" size="xs" @click="editing = JSON.parse(JSON.stringify(r))">{{ t('replication.edit') }}</Button>
          <Button variant="ghost" size="xs" class="text-error" @click="remove(r)">{{ t('replication.remove') }}</Button>
        </span>
      </li>
    </ul>
    <p v-else-if="!editing" class="mt-3 text-sm text-base-content/70">{{ t('replication.none') }}</p>

    <form v-if="editing" class="mt-3 grid gap-3 rounded-field border border-base-300 p-3 sm:grid-cols-2" @submit.prevent="save">
      <label class="text-xs text-base-content/80">{{ t('replication.source') }}
        <NativeSelect v-model="editing.source" wrapper-class="mt-1">
          <NativeSelectOption v-for="d in datasets" :key="d" :value="d">{{ d }}</NativeSelectOption>
        </NativeSelect>
      </label>
      <label class="text-xs text-base-content/80">{{ t('replication.to') }}
        <NativeSelect v-model="editing.target.kind" wrapper-class="mt-1">
          <NativeSelectOption value="local">{{ t('replication.local') }}</NativeSelectOption>
          <NativeSelectOption value="ssh">{{ t('replication.ssh') }}</NativeSelectOption>
        </NativeSelect>
      </label>
      <template v-if="editing.target.kind === 'ssh'">
        <label class="text-xs text-base-content/80">{{ t('replication.host') }}
          <Input v-model="editing.target.host" required class="mt-1" placeholder="nas2.lan" />
        </label>
        <div class="grid grid-cols-2 gap-3">
          <label class="text-xs text-base-content/80">{{ t('replication.user') }}
            <Input v-model="editing.target.user" required class="mt-1" />
          </label>
          <label class="text-xs text-base-content/80">{{ t('replication.port') }}
            <Input v-model.number="editing.target.port" type="number" min="1" max="65535" class="mt-1 tabular-nums" />
          </label>
        </div>
        <label class="text-xs text-base-content/80 sm:col-span-2">{{ t('replication.key') }}
          <Input v-model="editing.target.keyPath" required class="mt-1 font-mono" />
          <span class="mt-1 block text-2xs text-base-content/70">{{ t('replication.keyHint') }}</span>
        </label>
      </template>
      <label class="text-xs text-base-content/80">{{ t('replication.targetDataset') }}
        <Input v-model="editing.target.dataset" required class="mt-1 font-mono" placeholder="backup/media" />
        <span class="mt-1 block text-2xs text-base-content/70">{{ t('replication.targetHint') }}</span>
      </label>
      <div class="grid grid-cols-2 gap-3">
        <label class="text-xs text-base-content/80">{{ t('replication.schedule') }}
          <NativeSelect v-model="editing.every" wrapper-class="mt-1">
            <NativeSelectOption v-for="e in ['hourly', 'daily', 'weekly']" :key="e" :value="e">{{ t(`replication.every.${e}`) }}</NativeSelectOption>
          </NativeSelect>
        </label>
        <label class="text-xs text-base-content/80">{{ t('replication.keep') }}
          <Input v-model.number="editing.keep" type="number" min="1" max="1000" class="mt-1 tabular-nums" />
        </label>
      </div>
      <label class="flex items-center gap-2 text-xs text-base-content/80 sm:col-span-2">
        <input v-model="editing.recursive" type="checkbox" class="checkbox checkbox-sm">
        {{ t('replication.recursive') }}
      </label>
      <div class="flex gap-2 sm:col-span-2">
        <Button size="sm" type="submit" :disabled="busy || invalid">{{ t('replication.review') }}</Button>
        <Button variant="ghost" size="sm" type="button" @click="editing = null">{{ t('replication.cancel') }}</Button>
      </div>
    </form>
    <p v-if="error" role="alert" class="mt-2 status-text text-error"><span class="status-tag">[ERR]</span> {{ error }}</p>
  </Card>
</template>
