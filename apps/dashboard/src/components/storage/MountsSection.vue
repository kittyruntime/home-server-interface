<script setup lang="ts">
import RemoteMountsSection from './RemoteMountsSection.vue'
import { useI18n } from 'vue-i18n'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Progress } from '@/components/ui/progress'
import { RefreshCwIcon } from '@lucide/vue'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { StorageLocation } from '../../lib/storage-nav'
import LoadingSpinner from '../ui/LoadingSpinner.vue'
import LoadingState from '../ui/LoadingState.vue'
import { ref, computed } from 'vue'
import { useStorageData, fmtBytes, usagePct, usageBarClass, lvToBlockDev, raidLevelLabel, deviceRole, type BlockDev } from './store'
import DeviceFormatWizard from './dialogs/DeviceFormatWizard.vue'
import DeviceMountDialog from './dialogs/DeviceMountDialog.vue'
import DeviceUnmountDialog from './dialogs/DeviceUnmountDialog.vue'
import VolumeHealthPanel from './VolumeHealthPanel.vue'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'

const { t } = useI18n()

const emit = defineEmits<{ navigate: [target: StorageLocation] }>()

const { loading, error, devices, raids, lvmLVs, refresh: refreshStorage } = useStorageData()
const volumePanel = ref<InstanceType<typeof VolumeHealthPanel> | null>(null)
function refresh() {
  void refreshStorage()
  void volumePanel.value?.refresh()
}

// ── Aggregated mount data ─────────────────────────────────────────────────────

type MountSource = 'disk' | 'raid' | 'lvm'

type MountEntry = {
  key:        string
  device:     string      // /dev/sdb1
  mountpoint: string
  fstype:     string
  source:     MountSource
  sourceLabel: string     // "RAID 1" | "LVM vg0/lv0" | "sdb"
  /** The page of the device the mount comes from (#40). */
  target:     StorageLocation
  usageTotal: number
  usageUsed:  number
  usageFree:  number
  bd:         BlockDev
}

type UnmountedEntry = {
  key:         string
  device:      string
  fstype:      string
  source:      MountSource
  sourceLabel: string
  target:      StorageLocation
  size:        number
  bd:          BlockDev
}

function allBlockDevFlat(): BlockDev[] {
  const out: BlockDev[] = []
  function walk(d: BlockDev) { out.push(d); d.children?.forEach(walk) }
  devices.value.forEach(walk)
  return out
}

const mounted = computed<MountEntry[]>(() => {
  const entries: MountEntry[] = []
  const raidNames = new Set(raids.value.map(r => r.name))

  // Physical disk partitions/raw disks that are mounted
  for (const bd of allBlockDevFlat()) {
    if (!bd.mountpoint) continue
    if (raidNames.has(bd.name)) continue              // RAID md device handled separately
    if (bd.type === 'dm' || bd.type === 'lvm') continue  // LVM DM handled via lvmLVs
    if (bd.fstype === 'swap') continue                // skip swap
    const parentDisk = devices.value.find(d => bd.name.startsWith(d.name) && d.type === 'disk')
    entries.push({
      key:         `disk:${bd.name}`,
      device:      `/dev/${bd.name}`,
      mountpoint:  bd.mountpoint,
      fstype:      bd.fstype,
      source:      'disk',
      sourceLabel: parentDisk?.name ?? bd.name,
      target:      { kind: 'disk', name: parentDisk?.name ?? bd.name },
      usageTotal:  bd.usageTotal,
      usageUsed:   bd.usageUsed,
      usageFree:   bd.usageFree,
      bd,
    })
  }

  // RAID arrays that are mounted
  for (const r of raids.value) {
    const bd = allBlockDevFlat().find(d => d.name === r.name)
    if (!bd?.mountpoint) continue
    entries.push({
      key:         `raid:${r.name}`,
      device:      `/dev/${r.name}`,
      mountpoint:  bd.mountpoint,
      fstype:      bd.fstype,
      source:      'raid',
      sourceLabel: raidLevelLabel(r.level),
      target:      { kind: 'array', name: r.name },
      usageTotal:  bd.usageTotal,
      usageUsed:   bd.usageUsed,
      usageFree:   bd.usageFree,
      bd,
    })
  }

  // LVM logical volumes that are mounted
  for (const lv of lvmLVs.value) {
    const bd = lvToBlockDev(lv, devices.value)
    if (!bd.mountpoint) continue
    entries.push({
      key:         `lvm:${lv.path}`,
      device:      lv.path,
      mountpoint:  bd.mountpoint,
      fstype:      bd.fstype,
      source:      'lvm',
      sourceLabel: `${lv.vgName}/${lv.name}`,
      target:      { kind: 'vg', name: lv.vgName },
      usageTotal:  bd.usageTotal,
      usageUsed:   bd.usageUsed,
      usageFree:   bd.usageFree,
      bd,
    })
  }

  return entries.sort((a, b) => a.mountpoint.localeCompare(b.mountpoint))
})

const unmounted = computed<UnmountedEntry[]>(() => {
  const entries: UnmountedEntry[] = []
  const raidNames = new Set(raids.value.map(r => r.name))

  for (const bd of allBlockDevFlat()) {
    if (bd.mountpoint || !bd.fstype) continue
    if (raidNames.has(bd.name)) continue
    if (bd.type === 'dm' || bd.type === 'lvm' || bd.isSystem) continue
    if (bd.fstype === 'swap') continue
    // RAID/LVM members carry a signature, not a mountable filesystem.
    if (deviceRole(bd)) continue
    const parentDisk = devices.value.find(d => bd.name.startsWith(d.name) && d.type === 'disk')
    entries.push({
      key:         `disk:${bd.name}`,
      device:      `/dev/${bd.name}`,
      fstype:      bd.fstype,
      source:      'disk',
      sourceLabel: parentDisk?.name ?? bd.name,
      target:      { kind: 'disk', name: parentDisk?.name ?? bd.name },
      size:        bd.size,
      bd,
    })
  }

  for (const r of raids.value) {
    const bd = allBlockDevFlat().find(d => d.name === r.name)
    if (!bd || bd.mountpoint || !bd.fstype) continue
    entries.push({
      key:         `raid:${r.name}`,
      device:      `/dev/${r.name}`,
      fstype:      bd.fstype,
      source:      'raid',
      sourceLabel: raidLevelLabel(r.level),
      target:      { kind: 'array', name: r.name },
      size:        bd.size,
      bd,
    })
  }

  for (const lv of lvmLVs.value) {
    const bd = lvToBlockDev(lv, devices.value)
    if (bd.mountpoint || !bd.fstype || bd.isSystem) continue
    entries.push({
      key:         `lvm:${lv.path}`,
      device:      lv.path,
      fstype:      bd.fstype,
      source:      'lvm',
      sourceLabel: `${lv.vgName}/${lv.name}`,
      target:      { kind: 'vg', name: lv.vgName },
      size:        lv.size,
      bd,
    })
  }

  return entries
})

const sourceBadgeClass: Record<MountSource, string> = {
  disk:  'bg-base-200 text-base-content/70 border-base-300 hover:border-base-300',
  raid:  'bg-info/10 text-info border-info/20 hover:bg-info/20',
  lvm:   'bg-secondary/10 text-secondary border-secondary/20 hover:bg-secondary/20',
}

// ── Format wizard ─────────────────────────────────────────────────────────────

// Device format/mount/unmount dialogs are shared components (see ./dialogs);
// these thin wrappers open them via template refs and refresh on success.
const formatWiz = ref<InstanceType<typeof DeviceFormatWizard> | null>(null)
const mountDlg  = ref<InstanceType<typeof DeviceMountDialog>  | null>(null)
const umountDlg = ref<InstanceType<typeof DeviceUnmountDialog> | null>(null)
function openFormat(dev: BlockDev) { formatWiz.value?.open(dev) }
function openMount(dev: BlockDev)  { mountDlg.value?.open(dev) }
function openUmount(dev: BlockDev) { umountDlg.value?.open(dev) }
</script>

<template>
  <div>
    <div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 mb-6">
      <div class="min-w-0 flex-1 basis-56">
        <h2 class="text-lg font-semibold text-base-content">{{ t('ui.storage.MountsSection.mounts') }}</h2>
        <p class="text-sm text-base-content/70 mt-0.5">{{ t('ui.storage.MountsSection.allMountedFilesystemsAcrossAll') }}</p>
      </div>
      <Button variant="ghost" size="icon-sm" @click="refresh" :disabled="loading" :tooltip="t('ui.storage.MountsSection.refresh')" :aria-label="t('ui.storage.MountsSection.refresh')" class="text-base-content/70 hover:text-base-content">
        <LoadingSpinner v-if="loading" class="text-base" />
        <RefreshCwIcon v-else class="w-4 h-4" aria-hidden="true" />
      </Button>
    </div>

    <LoadingState v-if="loading && !mounted.length && !unmounted.length" variant="block" />
    <Alert variant="destructive" v-else-if="error" class="mt-4"><AlertDescription>{{ error }}</AlertDescription></Alert>

    <template v-else>
      <VolumeHealthPanel ref="volumePanel" />

      <!-- Mounted filesystems -->
      <div v-if="mounted.length === 0" class="rounded-xl border border-dashed border-base-300 bg-base-100 px-4 py-6 text-center text-sm text-base-content/70 mb-6">
        {{ t('ui.storage.MountsSection.noFilesystemsCurrentlyMounted') }}
      </div>
      <div v-else class="mb-8">
        <div class="space-y-2 @3xl/content:hidden"><article v-for="e in mounted" :key="e.key" class="rounded-xl border border-base-300 bg-base-100 p-3"><div class="flex min-w-0 items-start justify-between gap-2"><div class="min-w-0"><strong class="block truncate font-mono text-xs text-base-content" :title="e.mountpoint">{{ e.mountpoint }}</strong><p class="mt-1 truncate font-mono text-2xs text-base-content/70" :title="e.device">{{ e.device }}</p></div><Badge variant="secondary">{{ e.fstype }}</Badge></div><div v-if="e.usageTotal>0" class="mt-3"><div class="mb-1 flex justify-between text-2xs text-base-content/70"><span>{{ fmtBytes(e.usageUsed) }} used</span><span>{{ fmtBytes(e.usageFree) }} free</span></div><div class="h-1.5 overflow-hidden rounded-full bg-base-200"><div class="h-full rounded-full" :class="usageBarClass(usagePct(e.bd))" :style="{width:usagePct(e.bd)+'%'}" /></div></div><div class="mt-3 flex items-center justify-between"><Button variant="link" @click="emit('navigate',e.target)" class="h-auto p-0 text-base-content/70">{{ e.sourceLabel }} →</Button><Button variant="outline" size="xs" v-if="!e.bd.isSystem" @click="openUmount(e.bd)">{{ t('ui.storage.MountsSection.unmount') }}</Button></div></article></div>
        <div class="hidden rounded-xl border border-base-300 overflow-hidden @3xl/content:block">
          <Table class="w-full text-sm border-collapse">
            <TableHeader>
              <TableRow class="bg-base-200 border-b border-base-300 text-base-content/70 text-xs uppercase tracking-caps">
                <TableHead class="text-left px-4 py-3 font-medium">{{ t('ui.storage.MountsSection.mountPoint') }}</TableHead>
                <TableHead class="text-left px-4 py-3 font-medium">{{ t('ui.storage.MountsSection.device') }}</TableHead>
                <TableHead class="text-left px-4 py-3 font-medium w-28">{{ t('ui.storage.MountsSection.source') }}</TableHead>
                <TableHead class="text-left px-4 py-3 font-medium w-16">FS</TableHead>
                <TableHead class="text-left px-4 py-3 font-medium w-44">{{ t('ui.storage.MountsSection.usedTotal') }}</TableHead>
                <TableHead class="text-right px-4 py-3 font-medium w-24">{{ t('ui.storage.MountsSection.actions') }}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody class="divide-y divide-base-300">
              <TableRow v-for="e in mounted" :key="e.key" class="hover:bg-base-200/30 transition-colors">
                <TableCell class="px-4 py-2.5 font-mono text-xs text-base-content">{{ e.mountpoint }}</TableCell>
                <TableCell class="px-4 py-2.5 font-mono text-xs text-base-content/70 truncate max-w-0 w-40">{{ e.device }}</TableCell>
                <TableCell class="px-4 py-2.5">
                  <Badge as="button" variant="outline" @click="emit('navigate', e.target)" :class="['rounded-sm hover:opacity-80', sourceBadgeClass[e.source]]">
                    {{ e.sourceLabel }} →
                  </Badge>
                </TableCell>
                <TableCell class="px-4 py-2.5 font-mono text-2xs text-base-content/70 uppercase">{{ e.fstype }}</TableCell>
                <TableCell class="px-4 py-2.5">
                  <div v-if="e.usageTotal > 0">
                    <div class="flex justify-between text-2xs text-base-content/70 mb-1">
                      <span>{{ fmtBytes(e.usageUsed) }}</span>
                      <span>{{ fmtBytes(e.usageTotal) }}</span>
                    </div>
                    <Progress class="h-1 bg-base-200 rounded-full" :model-value="usagePct(e.bd)" :indicator-class="['rounded-full', usageBarClass(usagePct(e.bd))]" />
                    <div class="text-2xs text-base-content/70 mt-0.5">{{ fmtBytes(e.usageFree) }} free</div>
                  </div>
                  <span v-else class="text-2xs text-base-content/70">-</span>
                </TableCell>
                <TableCell class="px-4 py-2.5 text-right">
                  <Button variant="outline" size="xs" v-if="!e.bd.isSystem" @click="openUmount(e.bd)"
                    class="text-2xs text-base-content/70 hover:border-warning/50 hover:text-warning">
                    {{ t('ui.storage.MountsSection.unmount') }}
                  </Button>
                </TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </div>
      </div>

      <!-- Unmounted with filesystem -->
      <template v-if="unmounted.length > 0">
        <h3 class="text-sm font-medium text-base-content/80 mb-3">{{ t('ui.storage.MountsSection.notMounted') }}</h3>
        <div class="space-y-2 @3xl/content:hidden"><article v-for="e in unmounted" :key="e.key" class="rounded-xl border border-base-300 bg-base-100 p-3"><div class="flex items-start justify-between gap-2"><div class="min-w-0"><strong class="block truncate font-mono text-xs text-base-content">{{ e.device }}</strong><p class="mt-1 text-2xs text-base-content/70">{{ e.fstype }} · {{ fmtBytes(e.size) }}</p></div><Badge variant="secondary">{{ e.sourceLabel }}</Badge></div><div class="mt-3 flex justify-end gap-2"><Button variant="outline" size="xs" @click="openFormat(e.bd)">{{ t('ui.storage.MountsSection.format') }}</Button><Button size="xs" @click="openMount(e.bd)">{{ t('ui.storage.MountsSection.mount') }}</Button></div></article></div>
        <div class="hidden rounded-xl border border-base-300 overflow-hidden @3xl/content:block">
          <Table class="w-full text-sm border-collapse">
            <TableHeader>
              <TableRow class="bg-base-200 border-b border-base-300 text-base-content/70 text-xs uppercase tracking-caps">
                <TableHead class="text-left px-4 py-3 font-medium">{{ t('ui.storage.MountsSection.device') }}</TableHead>
                <TableHead class="text-left px-4 py-3 font-medium w-28">{{ t('ui.storage.MountsSection.source') }}</TableHead>
                <TableHead class="text-left px-4 py-3 font-medium w-16">FS</TableHead>
                <TableHead class="text-left px-4 py-3 font-medium w-24">{{ t('ui.storage.MountsSection.taille') }}</TableHead>
                <TableHead class="text-right px-4 py-3 font-medium w-32">{{ t('ui.storage.MountsSection.actions') }}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody class="divide-y divide-base-300">
              <TableRow v-for="e in unmounted" :key="e.key" class="hover:bg-base-200/30 transition-colors">
                <TableCell class="px-4 py-2.5 font-mono text-xs text-base-content/80">{{ e.device }}</TableCell>
                <TableCell class="px-4 py-2.5">
                  <Badge as="button" variant="outline" @click="emit('navigate', e.target)" :class="['rounded-sm hover:opacity-80', sourceBadgeClass[e.source]]">
                    {{ e.sourceLabel }} →
                  </Badge>
                </TableCell>
                <TableCell class="px-4 py-2.5 font-mono text-2xs text-base-content/70 uppercase">{{ e.fstype }}</TableCell>
                <TableCell class="px-4 py-2.5 text-xs text-base-content/70 tabular-nums">{{ fmtBytes(e.size) }}</TableCell>
                <TableCell class="px-4 py-2.5 text-right flex items-center justify-end gap-1.5">
                  <Button variant="outline" size="xs" @click="openFormat(e.bd)"
                    class="text-2xs text-base-content/70 hover:border-primary/50 hover:text-primary">
                    {{ t('ui.storage.MountsSection.format') }}
                  </Button>
                  <Button variant="outline" size="xs" @click="openMount(e.bd)"
                    class="text-2xs text-base-content/70 hover:border-success/50 hover:text-success">
                    {{ t('ui.storage.MountsSection.mount') }}
                  </Button>
                </TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </div>
      </template>
    </template>

    <!-- Shared device dialogs (format / mount / unmount) -->
    <DeviceFormatWizard ref="formatWiz" @done="refresh" @mount="d => mountDlg?.open(d)" />
    <DeviceMountDialog ref="mountDlg" @done="refresh" />
    <DeviceUnmountDialog ref="umountDlg" @done="refresh" />

    <div class="mt-10 border-t border-base-300 pt-6">
      <RemoteMountsSection />
    </div>
  </div>
</template>
