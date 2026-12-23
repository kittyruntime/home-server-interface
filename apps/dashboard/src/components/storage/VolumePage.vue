<script setup lang="ts">
import StackChain from './StackChain.vue'
import { useI18n } from 'vue-i18n'
import { Alert } from '@/components/ui/alert'
import { Progress } from '@/components/ui/progress'
import { ref, computed, watch } from 'vue'
import { trpc } from '../../lib/trpc'
import { usePageRefresh } from './page-refresh'
import ObjectPage, { type ObjectTab } from './ObjectPage.vue'
import ActivityList from './ActivityList.vue'
import DeviceMountDialog from './dialogs/DeviceMountDialog.vue'
import DeviceUnmountDialog from './dialogs/DeviceUnmountDialog.vue'
import { useStorageData, fmtBytes, type BlockDev } from './store'
import type { StorageLocation, StorageSection } from '../../lib/storage-nav'
import { volumeTargets } from './object-targets'
import { applyPlanned } from '../../lib/plan'
import { removeNotice } from '../../lib/confirm-text'
import ExpandVolumeDialog from './dialogs/ExpandVolumeDialog.vue'
import DescriptionCard from './DescriptionCard.vue'
import VolumeLuksCard from './VolumeLuksCard.vue'
import VolumeQuotaCard from './VolumeQuotaCard.vue'
import ZfsSpaceCard from './ZfsSpaceCard.vue'
import { expansionLine } from './expand'
import { useAuth } from '../../lib/auth'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'

const { t } = useI18n()

// The page of one volume (#40): where the data lives, what it is made of,
// what uses it, and what was done to it.

const props = defineProps<{ id: string }>()
const emit = defineEmits<{
  navigate: [target: StorageSection | StorageLocation]
  named: [name: string]
}>()

type Overview = Awaited<ReturnType<typeof trpc.storage.volumes.overview.query>>
type Volume = Overview['volumes'][number]

const volume  = ref<Volume | null>(null)
const loading = ref(true)
const error   = ref('')
const gone    = ref(false)
const tab     = ref<ObjectTab>('overview')
const { devices, refresh: refreshDevices } = useStorageData({ autoRefresh: false })
const { isAdmin } = useAuth()

// Expand (#7): the dialog, and an expansion waiting for its array.
const expandDlg = ref<InstanceType<typeof ExpandVolumeDialog> | null>(null)
type Pending = Awaited<ReturnType<typeof trpc.storage.volumes.expansions.query>>[number]
const pending = ref<Pending | null>(null)
async function loadPending() {
  try {
    const list = await trpc.storage.volumes.expansions.query()
    pending.value = list.find(e => e.uuid === props.id && e.phase !== 'done') ?? null
  } catch { pending.value = null }
}
const retrying = ref(false)
async function retryExpansion() {
  retrying.value = true
  try { await trpc.storage.volumes.retryExpansion.mutate({ id: props.id }); await loadPending() } finally { retrying.value = false }
}

// Remove volume (#40): one plan for its shares, its stack and its Places.
const removeError = ref('')
async function removeVolume() {
  const v = volume.value
  if (!v) return
  removeError.value = ''
  try {
    await applyPlanned('volume.remove', { id: v.id }, {
      domain: 'volume', title: t('uis.storage.VolumePage.removeTheVolume', { p0: v.name }), actionLabel: t('uis.storage.VolumePage.removeVolume'), danger: true, confirmText: v.name,
      notice: removeNotice(v.name, v.space ? fmtBytes(v.space.used) : undefined),
    })
    emit('navigate', 'volumes')
  } catch (e) {
    removeError.value = e instanceof Error ? e.message : String(e)
  }
}

async function load() {
  error.value = ''
  void loadPending()
  try {
    const o = await trpc.storage.volumes.overview.query()
    // A volume keeps its page when its id changes (formatted again, or a
    // missing volume that came back): found again by its mount point.
    const was = volume.value
    volume.value = o.volumes.find(v => v.id === props.id)
      ?? (was?.mountPoint || was?.expectedMountPoint
        ? o.volumes.find(v => (v.mountPoint ?? v.expectedMountPoint) === (was.mountPoint ?? was.expectedMountPoint)) ?? null
        : null)
    gone.value = !volume.value
    if (volume.value) emit('named', volume.value.name)
  } catch (e) {
    error.value = e instanceof Error ? e.message : t('texts.couldNotReadTheVolume')
  } finally {
    loading.value = false
  }
}
watch(() => props.id, () => { loading.value = true; tab.value = 'overview'; void load() }, { immediate: true })

const REDUNDANCY: Record<string, string> = {
  none: t('texts.noRedundancy'), raid0: t('texts.stripedNoRedundancy'), raid1: t('texts.mirror'),
  raid4: 'RAID 4', raid5: 'RAID 5', raid6: 'RAID 6', raid10: 'RAID 10',
  raidz1: 'RAID-Z1', raidz2: 'RAID-Z2', raidz3: 'RAID-Z3',
}
const LAYER: Record<string, string> = {
  filesystem: t('texts.folder'), lv: t('texts.logicalVolume2'), vg: t('texts.volumeGroup'), array: t('texts.raidArray'), partition: t('texts.partition'), disk: t('texts.disk2'),
}

const health = computed(() => {
  const v = volume.value
  if (!v) return { cls: '', text: '' }
  if (v.state === 'missing') return { cls: 'text-error', dot: 'bg-error', text: t('uis.storage.VolumePage.missing') }
  const bad = v.issues.find(i => i.kind === 'degraded' || i.kind === 'blocked')
  if (bad) return { cls: 'text-error', dot: 'bg-error', text: bad.text }
  if (v.issues.length) return { cls: 'text-warning', dot: 'bg-warning', text: v.issues[0]!.text }
  if (v.state === 'not-mounted') return { cls: 'text-base-content/70', dot: 'bg-base-content/70', text: t('uis.storage.VolumePage.notMounted') }
  return { cls: 'text-base-content/80', dot: 'bg-success', text: t('uis.storage.VolumePage.healthy') }
})
const usedPct = computed(() => volume.value?.space ? Math.round((volume.value.space.used / volume.value.space.total) * 100) : 0)

// Audit targets naming this volume. The last mount point seen is kept: an
// unmount clears it from the volume but is logged under it.
const lastMount = ref<string | undefined>()
watch(() => volume.value?.mountPoint, mp => { if (mp) lastMount.value = mp }, { immediate: true })
const targets = computed(() => volume.value ? volumeTargets(volume.value, lastMount.value) : [])

// Keep the page current while it is open (a disk can be unplugged, the
// missing-volume guard can unmount a volume).
usePageRefresh(load)

function openLayer(kind: string, name: string) {
  // A partition opens its disk's page (which resolves it).
  if (kind === 'disk' || kind === 'partition') emit('navigate', { kind: 'disk', name })
  else if (kind === 'array') emit('navigate', { kind: 'array', name })
  else if (kind === 'vg') emit('navigate', { kind: 'vg', name })
  else if (kind === 'lv') {
    const vg = volume.value?.stack.find(l => l.kind === 'vg')?.name
    emit('navigate', vg ? { kind: 'vg', name: vg } : 'pools')
  }
}

async function device(): Promise<BlockDev | undefined> {
  if (!devices.value.length) await refreshDevices()
  const find = (list: BlockDev[]): BlockDev | undefined => {
    for (const d of list) {
      if (d.name === volume.value?.device) return d
      const c = find(d.children ?? [])
      if (c) return c
    }
    return undefined
  }
  return find(devices.value)
}
const mountDlg  = ref<InstanceType<typeof DeviceMountDialog> | null>(null)
const umountDlg = ref<InstanceType<typeof DeviceUnmountDialog> | null>(null)
// The device may have gone since the page loaded: reload instead of doing
// nothing.
async function mount()   { const d = await device(); if (d) mountDlg.value?.open(d); else void load() }
async function unmount() { const d = await device(); if (d) umountDlg.value?.open(d); else void load() }
async function afterChange() { await refreshDevices(); await load(); await loadLuks() }

// Encrypted volumes: a locked one reads as missing to the guard; its card says
// why and unlocks it.
type LuksRow = Awaited<ReturnType<typeof trpc.storage.volumes.luks.query>>['volumes'][number]
const luksRows = ref<LuksRow[]>([])
async function loadLuks() {
  if (!isAdmin.value) return
  try { luksRows.value = (await trpc.storage.volumes.luks.query()).volumes } catch { luksRows.value = [] }
}
void loadLuks()
const luks = computed(() => {
  const mp = volume.value?.mountPoint ?? volume.value?.expectedMountPoint
  return mp ? luksRows.value.find(r => r.mountPoint === mp) ?? null : null
})
</script>

<template>
  <ObjectPage
    v-model:tab="tab"
    :title="volume?.name ?? ''"
    :subtitle="volume ? (volume.mountPoint ?? `/dev/${volume.device}`) : ''"
    :loading="loading"
    :error="error"
    :gone="gone ? { text: t('texts.thisVolumeIsNoLongerThere'), back: t('texts.backToVolumes') } : undefined"
    @back="emit('navigate', 'volumes')"
  >
    <template v-if="volume" #chips>
      <Badge variant="secondary">{{ REDUNDANCY[volume.redundancy] }}</Badge>
      <span class="inline-flex items-center gap-1.5 text-xs" :class="health.cls">
        <span class="w-1.5 h-1.5 rounded-full" :class="health.dot" />{{ health.text }}
      </span>
    </template>

    <template v-if="volume" #figure>
      <div v-if="volume.space" class="max-w-md">
        <div class="flex items-baseline gap-2">
          <span class="font-figure font-bold text-2xl tabular-nums text-base-content">{{ fmtBytes(volume.space.used) }}</span>
          <span class="text-xs text-base-content/70">{{ t('uip.storage.VolumePage.usedOfFree', { p0: fmtBytes(volume.space.total), p1: fmtBytes(volume.space.free) }) }}</span>
        </div>
        <Progress class="mt-2 h-1.5 rounded-full bg-base-200" :model-value="usedPct" :indicator-class="['rounded-full', usedPct > 90 ? 'bg-warning' : 'bg-base-content']" />
      </div>
      <StackChain :volume="volume" class="mt-3" />
    </template>

    <template v-if="volume" #actions>
      <Button size="sm" v-if="volume.state === 'not-mounted'" @click="mount">{{ t('ui.storage.VolumePage.mount') }}</Button>
      <Button variant="outline" size="sm" v-else-if="volume.state === 'mounted'" @click="unmount">{{ t('ui.storage.VolumePage.unmount') }}</Button>
      <Button variant="outline" size="sm" v-if="isAdmin && volume.state !== 'missing' && !pending" @click="expandDlg?.open(volume)">{{ t('ui.storage.VolumePage.expand') }}</Button>
    </template>

    <template v-if="volume" #overview>
      <div class="space-y-4">
        <div v-if="pending" class="flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm"
          :class="pending.phase === 'failed' ? 'border-error/30 bg-error/5' : 'border-info/30 bg-info/5'">
          <span class="text-base-content">{{ expansionLine(pending, null) }}</span>
          <Button variant="outline" size="sm" v-if="pending.phase === 'failed' && isAdmin" :disabled="retrying" @click="retryExpansion">{{ t('ui.storage.VolumePage.retry') }}</Button>
        </div>
        <VolumeLuksCard v-if="luks" :entry="luks" @changed="afterChange" />
        <Alert variant="destructive" v-if="volume.state === 'missing' && !(luks && !luks.open)" class="block text-base-content" role="note">
          {{ t('ui.storage.VolumePage.hsiMountsThisVolumeAt') }} <span>{{ volume.mountPoint }}</span>{{ t('ui.storage.VolumePage.butItsDiskWasNot') }}
          <Button variant="link" class="h-auto p-0 ml-1" @click="emit('navigate', 'mounts')">{{ t('ui.storage.VolumePage.openMounts') }}</Button>
        </Alert>
        <ul v-else-if="volume.issues.length" class="space-y-1.5">
          <li v-for="(i, n) in volume.issues" :key="n" class="status-text" :class="i.kind === 'degraded' || i.kind === 'blocked' ? 'text-error' : 'text-warning'">
            <span class="status-tag">{{ i.kind === 'degraded' || i.kind === 'blocked' ? '[ERR]' : '[WARN]' }}</span> {{ i.text }}
          </li>
        </ul>
        <DescriptionCard v-if="volume.mountPoint" :mount-point="volume.mountPoint" @changed="afterChange" />

        <ZfsSpaceCard v-if="volume.engine === 'zfs' && volume.device" :dataset="volume.device" @open-snapshots="emit('navigate', 'snapshots')" />

        <div>
          <h3 class="eyebrow mb-2">{{ t('ui.storage.VolumePage.usedBy') }}</h3>
          <dl class="rounded-xl border border-base-300 bg-base-100 divide-y divide-base-300 text-sm">
            <div class="flex gap-4 px-4 py-2.5"><dt class="w-20 shrink-0 text-base-content/70">{{ t('ui.storage.VolumePage.places') }}</dt><dd class="text-base-content">{{ volume.usedBy.places.map(p => p.name).join(', ') || '-' }}</dd></div>
            <div class="flex gap-4 px-4 py-2.5"><dt class="w-20 shrink-0 text-base-content/70">{{ t('ui.storage.VolumePage.shares') }}</dt><dd class="font-mono text-xs text-base-content self-center">{{ volume.usedBy.shares.join(', ') || '-' }}</dd></div>
            <div class="flex gap-4 px-4 py-2.5"><dt class="w-20 shrink-0 text-base-content/70">{{ t('ui.storage.VolumePage.apps') }}</dt><dd class="text-base-content">{{ volume.usedBy.apps.join(', ') || '-' }}</dd></div>
          </dl>
        </div>

        <VolumeQuotaCard v-if="isAdmin && volume.mountPoint && volume.state !== 'missing' && (volume.fstype === 'ext4' || volume.fstype === 'xfs')" :mount-point="volume.mountPoint" />

        <p class="text-xs text-base-content/70">
          <span v-if="volume.fstype" class="font-mono">{{ volume.fstype }}</span>
          <template v-if="volume.tolerates"> {{ t('uip.storage.VolumePage.survivesFailed', { p0: volume.tolerates, p1: volume.tolerates === 1 ? t('texts.disk') : t('texts.disks2') }) }}</template>
          <template v-else-if="volume.state !== 'missing'"> {{ t('ui.storage.VolumePage.aFailedDiskLosesThis') }}</template>
        </p>

        <section v-if="isAdmin && volume.state !== 'missing'" class="rounded-xl border border-error/30 px-4 py-3">
          <h3 class="text-sm font-semibold text-error">{{ t('ui.storage.VolumePage.removeThisVolume') }}</h3>
          <p class="mt-1 text-xs text-base-content/80">
            {{ t('ui.storage.VolumePage.erases') }} <template v-if="volume.space">{{ t('uip.storage.VolumePage.theItHolds', { p0: fmtBytes(volume.space.used) }) }}</template><template v-else>{{ t('ui.storage.VolumePage.itsData') }}</template>{{ t('ui.storage.VolumePage.disksUsedOnlyByThis') }}
            <template v-if="volume.usedBy.places.length">{{ t('ui.storage.VolumePage.itsPlacesAndTheirShares') }}</template>
          </p>
          <p v-if="volume.usedBy.apps.length" class="mt-2 status-text text-warning">
            <span class="status-tag">[WARN]</span> {{ t('texts.appsKeepData', { p0: volume.usedBy.apps.join(', ') }, volume.usedBy.apps.length) }}
          </p>
          <p v-if="removeError" role="alert" class="mt-2 status-text text-error"><span class="status-tag">[ERR]</span> {{ removeError }}</p>
          <Button variant="destructive" size="sm" class="mt-3" :disabled="volume.usedBy.apps.length > 0" @click="removeVolume">{{ t('ui.storage.VolumePage.removeVolume') }}</Button>
        </section>
      </div>
    </template>

    <template v-if="volume" #structure>
      <p v-if="!volume.stack.length" class="text-sm text-base-content/70">{{ t('ui.storage.VolumePage.theDevicesOfThisVolume') }}</p>
      <ol v-else class="space-y-1.5 max-w-lg">
        <li v-for="(layer, i) in volume.stack" :key="`${layer.kind}:${layer.name}`">
          <component
            :is="layer.kind === 'filesystem' ? 'div' : 'button'"
            :class="['w-full flex items-center justify-between gap-3 rounded-lg border border-base-300 bg-base-100 px-3 py-2 text-left text-sm',
                     layer.kind !== 'filesystem' && 'hover:border-base-300 transition-colors']"
            @click="layer.kind !== 'filesystem' && openLayer(layer.kind, layer.name)"
          >
            <span class="text-base-content/70 text-xs w-28 shrink-0">{{ LAYER[layer.kind] }}</span>
            <span class="flex-1 min-w-0 truncate font-mono text-xs text-base-content">{{ layer.name }}</span>
            <span v-if="layer.kind !== 'filesystem'" aria-hidden="true" class="text-base-content/70">→</span>
          </component>
          <div v-if="i < volume.stack.length - 1 && volume.stack[i + 1]!.kind !== layer.kind" aria-hidden="true" class="pl-4 text-xs leading-4 text-base-content/70">↓</div>
        </li>
      </ol>
    </template>

    <template v-if="volume" #activity>
      <ActivityList :targets="targets" />
    </template>
  </ObjectPage>

  <DeviceMountDialog ref="mountDlg" @done="afterChange" />
  <DeviceUnmountDialog ref="umountDlg" @done="afterChange" />
  <ExpandVolumeDialog ref="expandDlg" @done="() => { void loadPending(); void afterChange() }" />
</template>
