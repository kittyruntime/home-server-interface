<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, ref } from 'vue'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import Modal from '../ui/Modal.vue'
import TypeBadge from './TypeBadge.vue'
import { applyPlanned } from '../../lib/plan'
import { useToast } from '../../lib/toast'
import { fmtBytes } from './store'
import { loadZfs, zfs } from './zfs-data'

// ZFS volumes: block devices cut from a pool, for virtual machines or iSCSI.
// Created, grown and deleted here; never shrunk (what lies beyond is lost).
const { t } = useI18n()
const toast = useToast()
type Zvol = { name: string; pool: string; size: number; used: number; sparse: boolean; device: string; inUse?: string }
const zvols = computed<Zvol[]>(() => ((zfs.value as { zvols?: Zvol[] } | null)?.zvols ?? []))
const parents = computed(() => (zfs.value?.datasets ?? []).map(d => d.name).sort())

// One dialog for both: create (no zvol) or grow (a zvol).
const dialog = ref<{ zvol?: Zvol; parent: string; name: string; gib: number; sparse: boolean } | null>(null)
const GIB = 1024 ** 3
function openCreate() {
  dialog.value = { parent: parents.value[0] ?? '', name: '', gib: 10, sparse: true }
}
function openGrow(z: Zvol) {
  dialog.value = { zvol: z, parent: '', name: z.name, gib: Math.ceil(z.size / GIB) + 1, sparse: z.sparse }
}
const nameOk = computed(() => !!dialog.value && (!!dialog.value.zvol || /^[A-Za-z0-9_.:-]{1,64}$/.test(dialog.value.name)))
const sizeOk = computed(() => !!dialog.value && dialog.value.gib > 0 && (!dialog.value.zvol || dialog.value.gib * GIB > dialog.value.zvol.size))

async function submit() {
  const d = dialog.value
  if (!d) return
  try {
    if (d.zvol) {
      await applyPlanned('zfs.zvol.resize', { name: d.zvol.name, size: Math.round(d.gib * GIB) }, { title: t('ui.storage.Zvols.growTitle', { name: d.zvol.name }), actionLabel: t('ui.storage.Zvols.grow') })
    } else {
      await applyPlanned('zfs.zvol.create', { name: `${d.parent}/${d.name}`, size: Math.round(d.gib * GIB), sparse: d.sparse }, { title: t('ui.storage.Zvols.createTitle', { name: `${d.parent}/${d.name}` }), actionLabel: t('ui.storage.Zvols.create') })
    }
    dialog.value = null
    await loadZfs()
  } catch (e: any) {
    if (e?.message !== '') toast.error(e?.message ?? t('ui.storage.Zfs.failed'))
  }
}
async function destroy(z: Zvol) {
  try {
    await applyPlanned('zfs.zvol.destroy', { name: z.name }, {
      title: t('ui.storage.Zvols.deleteTitle', { name: z.name }), actionLabel: t('ui.storage.Zvols.delete'),
      danger: true, confirmText: z.name, notice: t('ui.storage.Zvols.deleteNotice'),
    })
    await loadZfs()
  } catch (e: any) {
    if (e?.message !== '') toast.error(e?.message ?? t('ui.storage.Zfs.failed'))
  }
}
</script>

<template>
  <div>
    <div class="mb-3 flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
      <div class="min-w-0 flex-1 basis-56">
        <h3 class="flex items-center gap-2 text-sm font-semibold text-base-content">{{ t('ui.storage.Zvols.heading') }}<TypeBadge type="zfs" /></h3>
        <p class="mt-0.5 text-xs text-base-content/70">{{ t('ui.storage.Zvols.subtitle') }}</p>
      </div>
      <Button variant="outline" size="xs" :disabled="!parents.length" @click="openCreate">{{ t('ui.storage.Zvols.create') }}</Button>
    </div>
    <Card v-if="!zvols.length" class="block gap-0 py-0 shadow-none px-4 py-6 text-center text-sm text-base-content/70">{{ t('ui.storage.Zvols.none') }}</Card>
    <Card v-else class="block gap-0 py-0 shadow-none">
      <ul class="divide-y divide-base-300">
        <li v-for="z in zvols" :key="z.name" class="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-sm">
          <span class="min-w-0 basis-full @2xl/content:basis-auto @2xl/content:flex-1">
            <span class="block truncate font-mono font-medium text-base-content">{{ z.name }}</span>
            <span class="block truncate font-mono text-2xs text-base-content/70">{{ z.device }}</span>
          </span>
          <span class="text-xs tabular-nums text-base-content/70">{{ t('ui.storage.Zvols.sizeLine', { size: fmtBytes(z.size), used: fmtBytes(z.used) }) }}</span>
          <span class="rounded-sm bg-base-200 px-1.5 py-0.5 text-2xs text-base-content/80">{{ z.sparse ? t('ui.storage.Zvols.sparse') : t('ui.storage.Zvols.reserved') }}</span>
          <span v-if="z.inUse" class="text-2xs text-base-content/70">{{ z.inUse }}</span>
          <span class="ml-auto flex gap-1">
            <Button variant="ghost" size="xs" @click="openGrow(z)">{{ t('ui.storage.Zvols.grow') }}</Button>
            <Button variant="ghost" size="xs" class="text-error" :disabled="!!z.inUse" @click="destroy(z)">{{ t('ui.storage.Zvols.delete') }}</Button>
          </span>
        </li>
      </ul>
    </Card>

    <Modal v-if="dialog" :label="dialog.zvol ? t('ui.storage.Zvols.growTitle', { name: dialog.zvol.name }) : t('ui.storage.Zvols.createHeading')" panel-class="w-full max-w-md" @close="dialog = null">
      <template #header>
        <div class="min-w-0">
          <h3 class="text-sm font-semibold text-base-content">{{ dialog.zvol ? t('ui.storage.Zvols.growTitle', { name: dialog.zvol.name }) : t('ui.storage.Zvols.createHeading') }}</h3>
          <p class="mt-0.5 text-xs text-base-content/70">{{ dialog.zvol ? t('ui.storage.Zvols.growHint') : t('ui.storage.Zvols.subtitle') }}</p>
        </div>
      </template>
      <div class="space-y-3 p-5 text-sm">
        <template v-if="!dialog.zvol">
          <label class="block">{{ t('ui.storage.Zvols.inside') }}
            <select v-model="dialog.parent" class="select select-sm mt-1 w-full font-mono">
              <option v-for="p in parents" :key="p" :value="p">{{ p }}</option>
            </select>
          </label>
          <label class="block">{{ t('ui.storage.Zvols.name') }}
            <Input v-model.trim="dialog.name" class="mt-1 font-mono" maxlength="64" placeholder="vm1" />
          </label>
        </template>
        <label class="block">{{ t('ui.storage.Zvols.size') }}
          <span class="mt-1 flex items-center gap-2"><Input v-model.number="dialog.gib" type="number" min="1" class="w-32 tabular-nums" /> GiB</span>
        </label>
        <label v-if="!dialog.zvol" class="flex items-start gap-2">
          <input v-model="dialog.sparse" type="checkbox" class="checkbox checkbox-sm mt-0.5">
          <span>{{ t('ui.storage.Zvols.sparseOption') }}<span class="block text-xs text-base-content/70">{{ t('ui.storage.Zvols.sparseHint') }}</span></span>
        </label>
        <div class="flex justify-end gap-2 pt-1">
          <Button variant="outline" @click="dialog = null">{{ t('ui.storage.PhysicalDisksSection.cancel') }}</Button>
          <Button :disabled="!nameOk || !sizeOk || (!dialog.zvol && !dialog.parent)" @click="submit">{{ t('ui.storage.ZfsCreate.review') }}</Button>
        </div>
      </div>
    </Modal>
  </div>
</template>
