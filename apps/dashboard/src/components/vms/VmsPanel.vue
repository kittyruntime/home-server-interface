<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { MonitorPlayIcon, PlusIcon } from '@lucide/vue'
import SearchInput from '../ui/SearchInput.vue'
import { Button } from '@/components/ui/button'
import EmptyState from '../ui/EmptyState.vue'
import LoadingState from '../ui/LoadingState.vue'
import VmRow from './VmRow.vue'
import CreateVmDialog from './CreateVmDialog.vue'
import EditVmDialog from './EditVmDialog.vue'
import RemoveVmDialog from './RemoveVmDialog.vue'
import BridgePending from './BridgePending.vue'
import VmSupportDialog from './VmSupportDialog.vue'
import { trpc } from '../../lib/trpc'
import VmScreen from './VmScreen.vue'
import { usePoll } from '../../lib/poll'
import { useToast } from '../../lib/toast'
import { newVmRequest, runVmOp, supportSections, useVms, vmSupportMissing, vmSupportOpen, type Vm, type VmAction, type VmCaps, type VmUse } from '../../lib/vms'

// Virtual machines (libvirt): the list, their actions in one click, and,
// when something is missing on the server, only what is missing.
const { t } = useI18n()
const toast = useToast()
const { data, error, refresh } = useVms()
// What the server supports, read from libvirt when the app opens and after a
// network change.
const caps = ref<VmCaps | null>(null)
async function loadCaps() {
  try { caps.value = await trpc.vm.caps.query() } catch { caps.value = null }
  vmSupportMissing.value = caps.value ? supportSections(caps.value).missing : 0
}
onMounted(loadCaps)
// What each VM uses. A failed reading shows nothing rather than an old figure.
const uses = ref<Record<string, VmUse>>({})
async function loadUses() {
  try { uses.value = Object.fromEntries((await trpc.vm.stats.query()).vms.map(u => [u.name, u])) } catch { uses.value = {} }
}
usePoll(loadUses, 5000)
const busy = ref('')

const available = computed(() => data.value?.availability.available ?? false)
const vms = computed(() => [...(data.value?.vms ?? [])].sort((a, b) => a.name.localeCompare(b.name)))
const search = ref('')
const shown = computed(() => {
  const q = search.value.trim().toLowerCase()
  return q ? vms.value.filter(v => v.name.toLowerCase().includes(q) || v.addresses.some(a => a.includes(q))) : vms.value
})
const counts = computed(() => ({
  running: vms.value.filter(v => v.state === 'running').length,
  stopped: vms.value.filter(v => v.state !== 'running').length,
}))

async function act(key: string, run: () => Promise<void>) {
  if (busy.value) return
  busy.value = key
  try {
    await run()
  } catch (e) {
    toast.error(e instanceof Error && e.message ? e.message : t('vms.failed'))
  } finally {
    busy.value = ''
    void refresh()
  }
}

const onAction = (v: Vm, a: Exclude<VmAction, 'screen'>) => act(`${v.name}:${a}`, () => runVmOp(`vm.${a}`, { name: v.name }))
const onAutostart = (v: Vm, on: boolean) => act(`${v.name}:autostart`, () => runVmOp('vm.autostart', { name: v.name, on }))
const onInternal = (v: Vm, on: boolean) => act(`${v.name}:network`, () => runVmOp('vm.network', { name: v.name, internal: on }))

const screenOf = ref<Vm | null>(null)
const removing = ref<Vm | null>(null)
const editing = ref<Vm | null>(null)
const creating = ref(false)
const openNew = () => { newVmRequest.value++ }
// The New VM button lives in the shell header and the window title.
watch(newVmRequest, () => { if (available.value) creating.value = true })
</script>

<template>
  <div class="flex h-full w-full flex-col">
    <div class="min-w-0 flex-1 overflow-y-auto">
      <div class="mx-auto w-full max-w-5xl px-4 py-5 sm:px-8 sm:py-8">
        <LoadingState v-if="!data && !error" variant="block" />

        <!-- The server cannot run VMs, or the list cannot be read: only that. -->
        <div v-else-if="(error && !data) || (data && !available)" class="flex min-h-[60vh] items-center justify-center">
          <EmptyState :message="error && !data ? t('vms.loadFailed') : t('vms.unavailableTitle')"
            :description="error && !data ? error : t(`vms.unavailable.${data!.availability.missing || 'virsh'}`)">
            <template #icon>
              <span class="grid size-16 place-items-center rounded-[23%] bg-base-200 text-base-content/60">
                <MonitorPlayIcon class="size-8" aria-hidden="true" />
              </span>
            </template>
          </EmptyState>
        </div>

        <div v-else-if="data && !vms.length" class="flex min-h-[60vh] flex-col items-center justify-center gap-4">
          <BridgePending class="w-full" @changed="() => { refresh(); loadCaps() }" />
          <EmptyState :message="t('vms.empty')" :description="t('vms.emptyHint')">
            <template #icon>
              <span class="grid size-16 place-items-center rounded-[23%] bg-base-200 text-base-content/60">
                <MonitorPlayIcon class="size-8" aria-hidden="true" />
              </span>
            </template>
            <template #action>
              <Button @click="openNew"><PlusIcon class="size-4" aria-hidden="true" />{{ t('vms.newVm') }}</Button>
            </template>
          </EmptyState>
        </div>

        <div v-else-if="data" class="content-in">
          <header class="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <div class="min-w-0">
              <h1 class="text-2xl font-semibold tracking-tight text-base-content">{{ t('vms.title') }}</h1>
              <p class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-base-content/70 tabular-nums">
                <span class="inline-flex items-center gap-1.5"><span class="size-1.5 rounded-full bg-success" />{{ t('vms.runningSummary', { n: counts.running }, counts.running) }}</span>
                <span class="inline-flex items-center gap-1.5"><span class="size-1.5 rounded-full bg-base-content/50" />{{ t('vms.stoppedSummary', { n: counts.stopped }, counts.stopped) }}</span>
              </p>
            </div>
            <SearchInput v-model="search" :placeholder="t('vms.search')" :aria-label="t('vms.search')" class="sm:w-72" />
          </header>

          <BridgePending class="mt-5" @changed="() => { refresh(); loadCaps() }" />

          <div v-if="!shown.length" class="py-16 text-center text-sm text-base-content/70">{{ t('vms.noResult', { q: search }) }}</div>
          <div v-else class="@container mt-7">
            <ul class="frost overflow-hidden rounded-box">
              <VmRow v-for="v in shown" :key="v.name" :vm="v" :use="uses[v.name]" :busy="busy"
                @action="a => onAction(v, a)" @screen="screenOf = v" @autostart="on => onAutostart(v, on)"
                @internal="on => onInternal(v, on)" @edit="editing = v" @remove="removing = v" />
            </ul>
          </div>
        </div>
      </div>
    </div>
    <CreateVmDialog v-if="creating && data" :caps="caps" :host="data.host" :network="data.network" :taken="vms.map(v => v.name)"
      @close="creating = false" @created="refresh" />
    <EditVmDialog v-if="editing && data" :vm="editing" :use="uses[editing.name]" :host="data.host" @close="editing = null" @changed="() => { refresh(); loadUses() }" />
    <RemoveVmDialog v-if="removing" :vm="removing" @close="removing = null" @removed="refresh" />
    <VmSupportDialog v-if="vmSupportOpen && caps" :caps="caps" @close="vmSupportOpen = false; loadCaps()" />
    <VmScreen v-if="screenOf" :name="screenOf.name" @close="screenOf = null" />
  </div>
</template>
