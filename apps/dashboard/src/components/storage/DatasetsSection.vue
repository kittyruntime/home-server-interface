<script setup lang="ts">
import PageHeader from '../ui/PageHeader.vue'
import TypeBadge from './TypeBadge.vue'
import { useToast } from '../../lib/toast'
import { applyPlanned } from '../../lib/plan'
import DatasetDialog from './DatasetDialog.vue'
import UnlockDialog from './UnlockDialog.vue'
import UserQuotaDialog from './UserQuotaDialog.vue'
import { useI18n } from 'vue-i18n'
import { computed, onMounted, ref } from 'vue'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import LoadingState from '../ui/LoadingState.vue'
import { trpc } from '../../lib/trpc'
import type { StorageLocation, StorageSection } from '../../lib/storage-nav'
import { fmtBytes } from './store'
import { loadZfs, zfs, type ZfsDataset } from './zfs-data'

// Every filesystem dataset of the imported pools. Those ZFS mounts on a folder
// of their own are volumes; the others say why they are not.
// `embedded`: under Volumes, as the settings of the ZFS datasets: a sub-heading.
defineProps<{ embedded?: boolean }>()
const emit = defineEmits<{ navigate: [target: StorageSection | StorageLocation] }>()
const { t } = useI18n()
type Overview = Awaited<ReturnType<typeof trpc.storage.volumes.overview.query>>
const overview = ref<Overview | null>(null)
const loading = ref(true)
onMounted(async () => {
  await Promise.all([loadZfs(), trpc.storage.volumes.overview.query().then(o => { overview.value = o }).catch(() => {})])
  loading.value = false
})

// A dataset's volume id is zfs:<pool guid>:<dataset>, as the server builds it.
const volumeOf = (d: ZfsDataset) => {
  const guid = zfs.value?.pools.find(p => p.name === d.pool)?.guid
  return guid ? overview.value?.volumes.find(v => v.id === `zfs:${guid}:${d.name}`) : undefined
}
const usedBy = (d: ZfsDataset) => {
  const v = volumeOf(d)
  if (!v) return ''
  return [...v.usedBy.places.map(p => p.name), ...v.usedBy.apps].join(', ')
}
const rows = computed(() => [...(zfs.value?.datasets ?? [])].sort((a, b) => a.name.localeCompare(b.name)))
const quotas = ref<string | null>(null)
const editing = ref<ZfsDataset | null>(null)
const toast = useToast()

const unlocking = ref<ZfsDataset | null>(null)
// An encryption root: the dataset whose passphrase unlocks it and its children.
const cryptRoot = (d: ZfsDataset) => !!d.encrypted && d.encryptionRoot === d.name

async function lock(d: ZfsDataset) {
  try {
    await applyPlanned('zfs.key.unload', { name: d.name }, {
      title: t('storage.crypt.lockTitle', { name: d.name }), actionLabel: t('storage.crypt.lock'), notice: t('storage.crypt.lockNotice'),
    })
    toast.success(t('storage.crypt.locked', { name: d.name }))
    await loadZfs()
  } catch (e: any) {
    if (e?.message !== '') toast.error(e?.message ?? t('ui.storage.Zfs.failed'))
  }
}

async function forgetKey(d: ZfsDataset) {
  try {
    await applyPlanned('zfs.key.forget', { name: d.name }, {
      title: t('storage.crypt.forgetTitle', { name: d.name }), actionLabel: t('storage.crypt.forget'), notice: t('storage.crypt.forgetNotice'),
    })
    await loadZfs()
  } catch (e: any) {
    if (e?.message !== '') toast.error(e?.message ?? t('ui.storage.Zfs.failed'))
  }
}

async function destroy(d: ZfsDataset) {
  try {
    await applyPlanned('zfs.dataset.destroy', { name: d.name }, {
      title: t('ui.storage.ZfsDataset.deleteTitle', { name: d.name }), actionLabel: t('ui.storage.ZfsDataset.delete'),
      danger: true, confirmText: d.name, notice: t('ui.storage.ZfsDataset.deleteNotice'),
    })
    toast.success(t('ui.storage.ZfsDataset.deleted', { name: d.name }))
    await loadZfs()
  } catch (e: any) {
    if (e?.message !== '') toast.error(e?.message ?? t('ui.storage.Zfs.failed'))
  }
}

const isVolume = (d: ZfsDataset) => d.mountPoint.startsWith('/') && (d.canMount ?? 'on') === 'on'
</script>

<template>
  <div>
    <div v-if="embedded" class="mb-4">
      <h3 class="flex items-center gap-2 text-sm font-semibold text-base-content">{{ t('ui.storage.Zfs.datasets') }}<TypeBadge type="zfs" /></h3>
      <p class="mt-0.5 text-sm text-base-content/70">{{ t('ui.storage.Zfs.datasetsSubtitle') }}</p>
    </div>
    <PageHeader v-else :title="t('ui.storage.Zfs.datasets')" :hint="t('ui.storage.Zfs.datasetsSubtitle')" />
    <LoadingState v-if="loading" variant="block" />
    <Card v-else-if="!rows.length" class="block gap-0 py-0 px-4 py-8 text-center text-sm text-base-content/70">{{ t('ui.storage.Zfs.noDatasets') }}</Card>
    <Card v-else class="block gap-0 py-0 overflow-x-auto">
      <table class="table table-sm">
        <thead>
          <tr>
            <th>{{ t('ui.storage.Zfs.colName') }}</th>
            <th class="hidden @2xl/content:table-cell">{{ t('ui.storage.Zfs.colMount') }}</th>
            <th class="text-right">{{ t('ui.storage.Zfs.colUsed') }}</th>
            <th class="hidden @2xl/content:table-cell text-right">{{ t('ui.storage.Zfs.colQuota') }}</th>
            <th class="hidden @2xl/content:table-cell text-right">{{ t('ui.storage.Zfs.colRatio') }}</th>
            <th class="hidden @2xl/content:table-cell">{{ t('ui.storage.Zfs.colUsedBy') }}</th>
            <th><span class="sr-only">{{ t('ui.storage.ZfsDataset.actions') }}</span></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="d in rows" :key="d.name">
            <td class="font-mono">
              <Button v-if="volumeOf(d)" variant="link" class="h-auto p-0 font-mono text-base-content" @click="emit('navigate', { kind: 'volume', id: volumeOf(d)!.id })">{{ d.name }}</Button>
              <span v-else>{{ d.name }}</span>
              <span v-if="d.encrypted" class="ml-1.5 inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 align-middle font-sans text-2xs font-semibold"
                :class="d.keyStatus === 'available' ? 'bg-base-200 text-base-content/80' : 'bg-warning/15 text-base-content'"
                :title="d.keyKept ? t('storage.crypt.keptHint') : undefined">
                {{ d.keyStatus === 'available' ? t('storage.crypt.badgeOpen') : t('storage.crypt.badgeLocked') }}<template v-if="d.keyKept && cryptRoot(d)"> · {{ t('storage.crypt.badgeKept') }}</template>
              </span>
              <!-- Narrow: the folder under the name, the other columns hidden. -->
              <span class="mt-0.5 block text-2xs text-base-content/70 @2xl/content:hidden">{{ d.mountPoint }}</span>
            </td>
            <td class="hidden @2xl/content:table-cell font-mono text-xs">
              <span v-if="isVolume(d)" :class="d.mounted ? '' : 'text-warning'">{{ d.mountPoint }}<template v-if="!d.mounted"> · {{ t('ui.storage.Zfs.notMounted') }}</template></span>
              <span v-else-if="d.mountPoint.startsWith('/')" class="text-base-content/70">{{ d.mountPoint }} · {{ t('ui.storage.Zfs.container', { cm: d.canMount }) }}</span>
              <span v-else class="text-base-content/70">{{ t('ui.storage.Zfs.notVolume', { mp: d.mountPoint }) }}</span>
            </td>
            <td class="whitespace-nowrap text-right tabular-nums">{{ fmtBytes(d.used) }}</td>
            <td class="hidden @2xl/content:table-cell whitespace-nowrap text-right tabular-nums">{{ d.quota ? fmtBytes(d.quota) : '-' }}</td>
            <td class="hidden @2xl/content:table-cell whitespace-nowrap text-right tabular-nums">{{ d.ratio.toFixed(2) }}×</td>
            <td class="hidden @2xl/content:table-cell max-w-48 truncate text-xs text-base-content/80">{{ usedBy(d) || '-' }}</td>
            <td class="whitespace-nowrap text-right">
              <template v-if="cryptRoot(d)">
                <Button v-if="d.keyStatus !== 'available' || !d.mounted" variant="ghost" size="xs" @click="unlocking = d">{{ t('storage.crypt.unlock') }}</Button>
                <Button v-else variant="ghost" size="xs" @click="lock(d)">{{ t('storage.crypt.lock') }}</Button>
                <Button v-if="d.keyKept" variant="ghost" size="xs" @click="forgetKey(d)">{{ t('storage.crypt.forget') }}</Button>
              </template>
              <Button v-if="isVolume(d)" variant="ghost" size="xs" @click="quotas = d.name">{{ t('storage.userQuota.button') }}</Button>
              <Button variant="ghost" size="xs" @click="editing = d">{{ t('ui.storage.ZfsDataset.edit') }}</Button>
              <Button v-if="d.name.includes('/')" variant="ghost" size="xs" class="text-error" @click="destroy(d)">{{ t('ui.storage.ZfsDataset.delete') }}</Button>
              <!-- A pool's root dataset goes with the pool: the empty slot keeps Edit in line. -->
              <span v-else class="invisible" aria-hidden="true"><Button variant="ghost" size="xs" tabindex="-1">{{ t('ui.storage.ZfsDataset.delete') }}</Button></span>
            </td>
          </tr>
        </tbody>
      </table>
    </Card>
    <UnlockDialog v-if="unlocking" :name="unlocking.name" :kept="!!unlocking.keyKept" @close="unlocking = null" @done="unlocking = null; void loadZfs()" />
    <UserQuotaDialog v-if="quotas" :dataset="quotas" @close="quotas = null" />
    <DatasetDialog v-if="editing" mode="edit" :dataset="editing" @close="editing = null" @done="editing = null; void loadZfs()" />
  </div>
</template>
