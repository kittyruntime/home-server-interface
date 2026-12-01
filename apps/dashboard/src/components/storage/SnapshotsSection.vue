<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, onMounted, ref } from 'vue'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import LoadingState from '../ui/LoadingState.vue'
import TermHelp from './TermHelp.vue'
import { trpc } from '../../lib/trpc'
import { applyPlanned } from '../../lib/plan'
import { useToast } from '../../lib/toast'
import { formatDateTime } from '../../lib/format-date'
import { fmtBytes } from './store'
import { loadZfs, zfs } from './zfs-data'
import { byDataset, fromLvm, snapKind, type Snap } from './snapshot-model'
import { useStorageData } from './store'
import TypeBadge from './TypeBadge.vue'
import SnapshotBrowser from './SnapshotBrowser.vue'
import ReplicationCard from './ReplicationCard.vue'
import { ChevronRightIcon } from '@lucide/vue'

// Snapshots of the ZFS datasets and of the LVM volumes: taken by hand or on a
// schedule (the hourly maintenance timer), browsed to restore a file, rolled
// back, deleted. An LVM snapshot takes a share of its volume group's space.
type Target = 'zfs' | 'lvm'
const { t } = useI18n()
const toast = useToast()
type Every = 'hourly' | 'daily' | 'weekly' | 'monthly'
type Rule = { dataset: string; every: Every; keep: number; sizePct?: number; type: Target }
const snaps = ref<Snap[]>([])
const rules = ref<Rule[]>([])
const draft = ref<Rule[]>([])
const loading = ref(true)
const browsing = ref<{ name: string; type: Target } | null>(null)
const { lvmLVs } = useStorageData()
const EVERY: Every[] = ['hourly', 'daily', 'weekly', 'monthly']
const KEEP: Record<Every, number> = { hourly: 24, daily: 14, weekly: 8, monthly: 12 }

async function load() {
  try {
    const [z, l] = await Promise.all([
      zfs.value?.available ? trpc.storage.zfs.snapshots.query() : Promise.resolve({ snapshots: [], rules: [] }),
      trpc.storage.zfs.lvmSnapshots.query().catch(() => ({ snapshots: [], rules: [] })),
    ])
    snaps.value = [...z.snapshots.map(s => ({ ...s, type: 'zfs' as const })), ...l.snapshots.map(fromLvm)]
    // One list of rules: an LVM one names vg/lv and carries its size.
    rules.value = [...z.rules.map(r => ({ ...r, type: 'zfs' as const })), ...l.rules.map(r => ({ dataset: r.lv, every: r.every, keep: r.keep, sizePct: r.sizePct, type: 'lvm' as const }))]
    draft.value = rules.value.map(x => ({ ...x }))
  } catch (e: any) {
    toast.error(e?.message ?? t('ui.storage.Zfs.failed'))
  }
}
onMounted(async () => {
  await loadZfs()
  try {
    const o = await trpc.storage.volumes.overview.query()
    lvmMounts.value = Object.fromEntries(o.volumes.flatMap(v => {
      const lv = v.stack.find(l => l.kind === 'lv'), vg = v.stack.find(l => l.kind === 'vg')
      return lv && vg ? [[`${vg.name}/${lv.name}`, v.mountPoint ?? '']] : []
    }))
  } catch { /* the targets stay as listed */ }
  await load()
  loading.value = false
})

const zfsTargets = computed(() => (zfs.value?.datasets ?? []).map(d => d.name).sort())
// Data volumes only (the worker refuses the system's LVs): mounted in /srv,
// /mnt or /media, or not mounted.
const lvmMounts = ref<Record<string, string>>({})
const lvmTargets = computed(() => lvmLVs.value.map(v => `${v.vgName}/${v.name}`)
  .filter(n => { const mp = lvmMounts.value[n]; return !mp || /^\/(srv|mnt|media)\//.test(mp) }).sort())
const datasets = computed(() => [...zfsTargets.value, ...lvmTargets.value])
const typeOf = (target: string): Target => (lvmTargets.value.includes(target) ? 'lvm' : 'zfs')
const groups = computed(() => byDataset(snaps.value, datasets.value))
const open = ref<Record<string, boolean>>({})
const dirty = computed(() => JSON.stringify(draft.value) !== JSON.stringify(rules.value))
const invalid = computed(() => {
  const seen = new Set<string>()
  return draft.value.some(r => {
    const k = `${r.dataset}@${r.every}`
    const dup = seen.has(k)
    seen.add(k)
    return dup || !r.dataset || !(r.keep >= 1 && r.keep <= 1000) || (r.type === 'lvm' && !(Number(r.sizePct) >= 1 && Number(r.sizePct) <= 100))
  })
})
function addRule() {
  const dataset = datasets.value.find(n => !draft.value.some(r => r.dataset === n)) ?? datasets.value[0] ?? ''
  const type = typeOf(dataset)
  draft.value.push({ dataset, every: 'daily', keep: KEEP.daily, type, ...(type === 'lvm' ? { sizePct: 10 } : {}) })
}

type Op = 'zfs.snapshot.create' | 'zfs.snapshot.destroy' | 'zfs.snapshot.rollback' | 'zfs.snapshot.rules'
  | 'lvm.snapshot.create' | 'lvm.snapshot.destroy' | 'lvm.snapshot.rollback' | 'lvm.snapshot.rules'
async function run(op: Op, input: Record<string, unknown>, opts: { title: string; actionLabel: string; danger?: boolean; confirmText?: string; notice?: string }, done: string) {
  try {
    await applyPlanned(op, input, opts)
    toast.success(done)
    await load()
  } catch (e: any) {
    if (e?.message !== '') toast.error(e?.message ?? t('ui.storage.Zfs.failed'))
  }
}
const take = (dataset: string) => typeOf(dataset) === 'lvm'
  ? run('lvm.snapshot.create', { lv: dataset, sizePct: 10 }, { title: t('ui.storage.ZfsSnap.takeTitle', { name: dataset }), actionLabel: t('ui.storage.ZfsSnap.take'), notice: t('ui.storage.LvmSnap.takeNotice') }, t('ui.storage.ZfsSnap.taken', { name: dataset }))
  : run('zfs.snapshot.create', { dataset }, { title: t('ui.storage.ZfsSnap.takeTitle', { name: dataset }), actionLabel: t('ui.storage.ZfsSnap.take') }, t('ui.storage.ZfsSnap.taken', { name: dataset }))
const destroy = (s: Snap) => run(s.type === 'lvm' ? 'lvm.snapshot.destroy' : 'zfs.snapshot.destroy', { snapshot: s.name }, { title: t('ui.storage.ZfsSnap.deleteTitle', { name: s.name }), actionLabel: t('ui.storage.ZfsSnap.delete'), danger: true }, t('ui.storage.ZfsSnap.deleted', { name: s.name }))
const rollback = (s: Snap) => run(s.type === 'lvm' ? 'lvm.snapshot.rollback' : 'zfs.snapshot.rollback', { snapshot: s.name }, {
  title: t('ui.storage.ZfsSnap.rollbackTitle', { name: s.dataset, snap: s.short }), actionLabel: t('ui.storage.ZfsSnap.rollback'),
  danger: true, confirmText: s.dataset, notice: s.type === 'lvm' ? t('ui.storage.LvmSnap.rollbackNotice') : t('ui.storage.ZfsSnap.rollbackNotice'),
}, t('ui.storage.ZfsSnap.rolledBack', { name: s.dataset }))
// Each type keeps its own file: only the types whose rules changed are saved.
async function saveRules() {
  const split = (rs: Rule[], type: Target) => rs.filter(r => r.type === type)
  const zfsNext = split(draft.value, 'zfs').map(r => ({ dataset: r.dataset, every: r.every, keep: r.keep }))
  const lvmNext = split(draft.value, 'lvm').map(r => ({ lv: r.dataset, every: r.every, keep: r.keep, sizePct: Number(r.sizePct ?? 10) }))
  const opts = { title: t('ui.storage.ZfsSnap.rulesTitle'), actionLabel: t('ui.storage.MaintenanceSection.saveSchedule') }
  if (JSON.stringify(zfsNext) !== JSON.stringify(split(rules.value, 'zfs').map(r => ({ dataset: r.dataset, every: r.every, keep: r.keep }))))
    await run('zfs.snapshot.rules', { rules: zfsNext }, opts, t('ui.storage.ZfsSnap.rulesSaved'))
  if (JSON.stringify(lvmNext) !== JSON.stringify(split(rules.value, 'lvm').map(r => ({ lv: r.dataset, every: r.every, keep: r.keep, sizePct: Number(r.sizePct ?? 10) }))))
    await run('lvm.snapshot.rules', { rules: lvmNext }, opts, t('ui.storage.ZfsSnap.rulesSaved'))
}

// Names HSI handles (the worker refuses others, such as one with a space).
const manageable = (s: Snap) => (s.type === 'lvm' ? /^[A-Za-z0-9+_.][A-Za-z0-9+_.-]{0,126}$/ : /^[A-Za-z0-9_.:-]{1,128}$/).test(s.short)
const KIND_CLASS: Record<string, string> = { manual: 'bg-base-200 text-base-content', repl: 'bg-info/15 text-base-content', other: 'bg-base-200 text-base-content/70' }
</script>

<template>
  <div>
    <div class="mb-4">
      <h2 class="flex items-center gap-1.5 text-lg font-semibold text-base-content">{{ t('ui.storage.ZfsSnap.heading') }}<TermHelp term="snapshot" /></h2>
      <p class="mt-0.5 text-sm text-base-content/70">{{ t('ui.storage.ZfsSnap.subtitle') }}</p>
    </div>
    <LoadingState v-if="loading" variant="block" />
    <Card v-else-if="!datasets.length" class="block gap-0 py-0 px-4 py-8 text-center text-sm text-base-content/70">{{ t('ui.storage.LvmSnap.noTargets') }}</Card>
    <template v-else>
      <Card class="mb-4 block gap-0 py-0 p-4">
        <h3 class="text-sm font-semibold text-base-content">{{ t('ui.storage.ZfsSnap.rulesHeading') }}</h3>
        <p class="mt-0.5 text-xs text-base-content/70">{{ t('ui.storage.ZfsSnap.rulesHint') }}</p>
        <p v-if="!draft.length" class="mt-3 text-sm text-base-content/70">{{ t('ui.storage.ZfsSnap.noRules') }}</p>
        <!-- One rule a line when wide; narrow, the dataset gets its own line. -->
        <div v-for="(r, i) in draft" :key="i" class="mt-3 flex flex-wrap items-center gap-2 text-sm">
          <select v-model="r.dataset" @change="r.type = typeOf(r.dataset); if (r.type === 'lvm' && !r.sizePct) r.sizePct = 10" class="select select-sm min-w-0 basis-full font-mono @xl/content:basis-auto @xl/content:w-auto" :aria-label="t('ui.storage.ZfsSnap.dataset')">
            <option v-for="n in datasets" :key="n" :value="n">{{ n }} ({{ typeOf(n) === 'lvm' ? 'LVM' : 'ZFS' }})</option>
            <option v-if="r.dataset && !datasets.includes(r.dataset)" :value="r.dataset">{{ t('ui.storage.ZfsSnap.gone', { name: r.dataset }) }}</option>
          </select>
          <span class="flex flex-1 flex-nowrap items-center gap-2 @xl/content:flex-none">
            <select v-model="r.every" class="select select-sm w-auto" :aria-label="t('ui.storage.ZfsSnap.every')" @change="r.keep = KEEP[r.every]">
              <option v-for="e in EVERY" :key="e" :value="e">{{ t(`ui.storage.ZfsSnap.everyOpt.${e}`) }}</option>
            </select>
            <label class="flex items-center gap-1.5 whitespace-nowrap">
              {{ t('ui.storage.ZfsSnap.keep') }}
              <input v-model.number="r.keep" type="number" min="1" max="1000" class="input input-sm w-16 tabular-nums">
            </label>
            <label v-if="r.type === 'lvm'" class="flex items-center gap-1.5 whitespace-nowrap" :title="t('ui.storage.LvmSnap.sizeHint')">
              {{ t('ui.storage.LvmSnap.size') }}
              <input v-model.number="r.sizePct" type="number" min="1" max="100" class="input input-sm w-16 tabular-nums"> %
            </label>
            <Button variant="ghost" size="xs" class="ml-auto @xl/content:ml-0" @click="draft.splice(i, 1)">{{ t('ui.storage.ZfsSnap.removeRule') }}</Button>
          </span>
        </div>
        <div class="mt-3 flex flex-wrap gap-2">
          <Button variant="outline" size="xs" @click="addRule">{{ t('ui.storage.ZfsSnap.addRule') }}</Button>
          <Button v-if="dirty" size="xs" :disabled="invalid" @click="saveRules">{{ t('ui.storage.MaintenanceSection.saveSchedule') }}</Button>
        </div>
      </Card>

      <ReplicationCard v-if="zfsTargets.length" :datasets="zfsTargets" />

      <Card v-for="g in groups" :key="g.dataset" class="mb-3 block gap-0 py-0">
        <div class="flex flex-wrap items-center gap-3 p-4">
          <button type="button" class="flex min-w-0 flex-1 items-center gap-2 text-left" :aria-expanded="!!open[g.dataset]" @click="open[g.dataset] = !open[g.dataset]">
            <ChevronRightIcon class="size-4 shrink-0 text-base-content/60 transition-transform" :class="open[g.dataset] && 'rotate-90'" aria-hidden="true" />
            <span class="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span class="break-all font-mono text-sm font-semibold text-base-content">{{ g.dataset }}</span><TypeBadge :type="typeOf(g.dataset)" />
              <span class="text-xs text-base-content/70">{{ t('ui.storage.ZfsSnap.count', { n: g.snaps.length }, g.snaps.length) }}<template v-if="g.used"> · {{ t('ui.storage.ZfsSnap.holding', { size: fmtBytes(g.used) }) }}</template></span>
            </span>
          </button>
          <Button variant="outline" size="xs" @click="take(g.dataset)">{{ t('ui.storage.ZfsSnap.take') }}</Button>
        </div>
        <ul v-if="open[g.dataset] && g.snaps.length" class="border-t border-base-300">
          <li v-for="s in g.snaps" :key="s.name" class="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-sm">
            <!-- Narrow: the name on its own line, then what and when, then the actions. -->
            <span class="min-w-0 basis-full truncate font-mono @3xl/content:basis-auto @3xl/content:flex-1" :title="s.short">{{ s.short }}</span>
            <span class="rounded-sm px-1.5 py-0.5 text-2xs font-semibold uppercase" :class="KIND_CLASS[snapKind(s.short)] ?? 'bg-engine-zfs/15 text-base-content'">{{ t(`ui.storage.ZfsSnap.kind.${snapKind(s.short)}`) }}</span>
            <span class="text-xs text-base-content/70">{{ formatDateTime(s.created * 1000) }}</span>
            <span v-if="s.merging" class="text-xs text-info">{{ t('ui.storage.LvmSnap.merging') }}</span>
            <span v-else-if="s.type === 'lvm'" class="text-xs tabular-nums @3xl/content:w-28 @3xl/content:text-right"
              :class="s.invalid ? 'text-error' : (s.usedPct ?? 0) >= 80 ? 'text-warning' : 'text-base-content/70'"
              :title="t('ui.storage.LvmSnap.usedHint')">{{ s.invalid ? t('ui.storage.LvmSnap.invalid') : t('ui.storage.LvmSnap.used', { pct: Math.round(s.usedPct ?? 0) }) }}</span>
            <span v-else class="text-xs text-base-content/70 tabular-nums @3xl/content:w-20 @3xl/content:text-right">{{ fmtBytes(s.used) }}</span>
            <span v-if="!manageable(s)" class="text-xs text-base-content/70">{{ t('ui.storage.ZfsSnap.unmanageable') }}</span>
            <span v-else-if="s.merging" />
            <span v-else class="ml-auto flex gap-1 @3xl/content:ml-0">
              <Button v-if="!s.invalid" variant="ghost" size="xs" @click="browsing = { name: s.name, type: s.type ?? 'zfs' }">{{ t('ui.storage.ZfsSnap.browse') }}</Button>
              <Button v-if="!s.invalid" variant="ghost" size="xs" @click="rollback(s)">{{ t('ui.storage.ZfsSnap.rollback') }}</Button>
              <Button variant="ghost" size="xs" class="text-error" @click="destroy(s)">{{ t('ui.storage.ZfsSnap.delete') }}</Button>
            </span>
          </li>
        </ul>
        <p v-else-if="open[g.dataset]" class="border-t border-base-300 px-4 py-3 text-sm text-base-content/70">{{ t('ui.storage.ZfsSnap.none') }}</p>
      </Card>
    </template>
    <SnapshotBrowser v-if="browsing" :snapshot="browsing.name" :type="browsing.type" @close="browsing = null" />
  </div>
</template>
