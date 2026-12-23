<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { DiscIcon, InfoIcon } from '@lucide/vue'
import Modal from '../ui/Modal.vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import IsoPicker from './IsoPicker.vue'
import { applyPlanned } from '../../lib/plan'
import { useToast } from '../../lib/toast'
import { editForm, editInput, isoStartDir, validateEdit, vmIsOff, type Vm, type VmEditProblem, type VmList, type VmUse } from '../../lib/vms'

// Change a VM: its CPUs, its memory, a larger disk, the disc in its drive.
// The list behind is read again every few seconds: the form keeps the values
// it opened with, and the plan refuses what no longer holds.
const props = defineProps<{ vm: Vm; use?: VmUse; host: VmList['host'] }>()
const emit = defineEmits<{ close: []; changed: [] }>()
const { t } = useI18n()
const toast = useToast()

const vm = props.vm
const from = editForm(vm, props.use)
const form = ref(editForm(vm, props.use))
const live = !vmIsOff(vm)
const byHand = (props.use?.disks ?? []).some(d => !d.growable)
const targets = Object.keys(from.disks)

const tried = ref(false)
const busy = ref(false)
const err = ref('')
const picking = ref(false)

const problems = computed(() => validateEdit(from, form.value, props.host))
const shown = (p: VmEditProblem) => tried.value && problems.value.includes(p)
const problemText = (p: VmEditProblem) => t(`vmEdit.problem.${p}`, { max: p === 'cpus' ? props.host.cpus : Math.floor(props.host.memoryMiB / 1024) })
const input = computed(() => editInput(vm.name, from, form.value))
const isoName = (p: string) => p.slice(p.lastIndexOf('/') + 1)
const isoDir = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/'

async function review() {
  tried.value = true
  err.value = ''
  if (problems.value.length || !input.value) return
  busy.value = true
  try {
    await applyPlanned('vm.update', input.value, { domain: 'storage', title: t('vmEdit.title', { name: vm.name }), actionLabel: t('vmEdit.planAction') })
    const later = live && ('cpus' in input.value || 'memoryMiB' in input.value)
    toast.success(t(later ? 'vmEdit.changedLater' : 'vmEdit.changed', { name: vm.name }))
    emit('changed')
    emit('close')
  } catch (e) {
    if (e instanceof Error && e.message) {
      err.value = e.message
      emit('changed') // a first step may have gone through
    }
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Modal :label="t('vmEdit.title', { name: vm.name })" panel-class="w-full max-w-lg" :show-close="false" :prevent-close="busy" @close="emit('close')">
    <div class="border-b border-base-300 px-5 py-4">
      <h3 class="truncate font-semibold text-base-content">{{ t('vmEdit.title', { name: vm.name }) }}</h3>
    </div>
    <form novalidate @submit.prevent="review">
      <div class="max-h-[65vh] space-y-5 overflow-y-auto p-5">
        <p v-if="live" class="flex items-start gap-2.5 rounded-lg bg-base-200 px-3 py-2.5 text-xs text-base-content/80">
          <InfoIcon class="mt-px size-4 shrink-0 text-info" aria-hidden="true" />{{ t('vmEdit.running') }}
        </p>

        <div>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class="text-xs font-medium text-base-content" for="vm-edit-cpus">{{ t('vmCreate.cpus') }}</label>
              <Input id="vm-edit-cpus" v-model.number="form.cpus" type="number" min="1" :max="host.cpus" class="mt-1 tabular-nums" :aria-invalid="shown('cpus')" />
            </div>
            <div>
              <label class="text-xs font-medium text-base-content" for="vm-edit-mem">{{ t('vmCreate.memory') }}</label>
              <Input id="vm-edit-mem" v-model.number="form.memoryGiB" type="number" min="0.5" step="0.5" class="mt-1 tabular-nums" :aria-invalid="shown('memory')" />
            </div>
          </div>
          <p v-for="p in (['cpus', 'memory'] as const).filter(shown)" :key="p" class="mt-1.5 text-xs text-error">{{ problemText(p) }}</p>
        </div>

        <div v-if="targets.length || byHand">
          <div v-for="d in targets" :key="d" class="mb-1.5">
            <label class="text-xs font-medium text-base-content" :for="`vm-edit-${d}`">{{ targets.length > 1 ? t('vmEdit.diskNamed', { name: d }) : t('vmEdit.disk') }}</label>
            <Input :id="`vm-edit-${d}`" v-model.number="form.disks[d]" type="number" :min="from.disks[d]" class="mt-1 tabular-nums" :aria-invalid="shown('disk')" />
          </div>
          <p v-if="shown('disk')" class="text-xs text-error">{{ problemText('disk') }}</p>
          <p v-else class="text-2xs text-base-content/70">{{ targets.length ? t('vmEdit.diskHint') : t('vmEdit.diskByHand') }}</p>
        </div>

        <div>
          <span class="text-xs font-medium text-base-content">{{ t('vmEdit.iso') }}</span>
          <p v-if="!vm.cdrom" class="mt-1 text-2xs text-base-content/70">{{ t('vmEdit.noDrive') }}</p>
          <template v-else>
            <div class="mt-1 flex items-center gap-3 rounded-lg border border-base-300 px-3 py-2.5">
              <DiscIcon class="size-4 shrink-0" :class="form.iso ? 'text-info' : 'text-base-content/50'" aria-hidden="true" />
              <span v-if="form.iso" class="min-w-0 flex-1">
                <span class="block truncate text-sm font-medium text-base-content">{{ isoName(form.iso) }}</span>
                <span class="block truncate font-mono text-2xs text-base-content/70">{{ isoDir(form.iso) }}</span>
              </span>
              <span v-else class="min-w-0 flex-1 text-sm text-base-content/70">{{ t('vmEdit.empty') }}</span>
              <Button v-if="form.iso" type="button" variant="ghost" size="sm" @click="form.iso = ''">{{ t('vmEdit.eject') }}</Button>
              <Button type="button" variant="outline" size="sm" @click="picking = true">{{ form.iso ? t('vmCreate.change') : t('vmCreate.browse') }}</Button>
            </div>
            <p v-if="form.iso" class="mt-1 text-2xs text-base-content/70">{{ t('vmEdit.isoHint') }}</p>
          </template>
        </div>
      </div>
      <div class="space-y-3 border-t border-base-300 px-5 py-4">
        <p v-if="err" role="alert" class="status-text text-error"><span class="status-tag">[ERR]</span> {{ err }}</p>
        <div class="flex gap-2">
          <Button type="button" variant="outline" class="flex-1 justify-center" :disabled="busy" @click="emit('close')">{{ t('vmCreate.cancel') }}</Button>
          <Button type="submit" class="flex-1 justify-center" :disabled="busy || !input">{{ t('vmCreate.review') }}</Button>
        </div>
      </div>
    </form>
    <IsoPicker v-if="picking" :start="isoStartDir(form.iso || from.iso, [])" @close="picking = false" @choose="p => { form.iso = p; picking = false }" />
  </Modal>
</template>
