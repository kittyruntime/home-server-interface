<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { MonitorPlayIcon, PlusIcon } from '@lucide/vue'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import EmptyState from '../ui/EmptyState.vue'
import LoadingState from '../ui/LoadingState.vue'
import VmRow from './VmRow.vue'
import CreateVmDialog from './CreateVmDialog.vue'
import RemoveVmDialog from './RemoveVmDialog.vue'
import BridgePending from './BridgePending.vue'
import VmSupportDialog from './VmSupportDialog.vue'
import { trpc } from '../../lib/trpc'
import VmScreen from './VmScreen.vue'
import { useToast } from '../../lib/toast'
import { newVmRequest, runVmOp, supportSections, useVms, vmSupportMissing, vmSupportOpen, type Vm, type VmAction, type VmCaps } from '../../lib/vms'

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
const busy = ref('')

const available = computed(() => data.value?.availability.available ?? false)
const vms = computed(() => [...(data.value?.vms ?? [])].sort((a, b) => a.name.localeCompare(b.name)))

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
const creating = ref(false)
const openNew = () => { newVmRequest.value++ }
// The New VM button lives in the shell header and the window title.
watch(newVmRequest, () => { if (available.value) creating.value = true })
</script>

<template>
  <div class="h-full overflow-y-auto @container/content">
    <div class="mx-auto max-w-5xl space-y-4 p-4 sm:p-6">
      <LoadingState v-if="!data && !error" variant="block" />
      <Card v-else-if="error && !data" class="block px-4 py-4 text-sm text-error" role="alert">{{ error }}</Card>

      <Card v-else-if="data && !available" class="block px-5 py-5">
        <div class="flex items-start gap-3">
          <MonitorPlayIcon class="mt-0.5 size-5 shrink-0 text-base-content/70" aria-hidden="true" />
          <p class="text-sm text-base-content/80">{{ t(`vms.unavailable.${data.availability.missing || 'virsh'}`) }}</p>
        </div>
      </Card>

      <template v-else-if="data">
        <BridgePending @changed="() => { refresh(); loadCaps() }" />
        <Card v-if="!vms.length" class="block py-0">
          <EmptyState :message="t('vms.empty')" :description="t('vms.emptyHint')">
            <template #icon><MonitorPlayIcon /></template>
            <template #action>
              <Button size="sm" @click="openNew"><PlusIcon aria-hidden="true" />{{ t('vms.newVm') }}</Button>
            </template>
          </EmptyState>
        </Card>
        <Card v-else class="block gap-0 py-0">
          <ul class="divide-y divide-base-300">
            <VmRow v-for="v in vms" :key="v.name" :vm="v" :busy="busy"
              @action="a => onAction(v, a)" @screen="screenOf = v" @autostart="on => onAutostart(v, on)"
              @internal="on => onInternal(v, on)" @remove="removing = v" />
          </ul>
        </Card>
      </template>
    </div>
    <CreateVmDialog v-if="creating && data" :caps="caps" :host="data.host" :network="data.network" :taken="vms.map(v => v.name)"
      @close="creating = false" @created="refresh" />
    <RemoveVmDialog v-if="removing" :vm="removing" @close="removing = null" @removed="refresh" />
    <VmSupportDialog v-if="vmSupportOpen && caps" :caps="caps" @close="vmSupportOpen = false; loadCaps()" />
    <VmScreen v-if="screenOf" :name="screenOf.name" @close="screenOf = null" />
  </div>
</template>
