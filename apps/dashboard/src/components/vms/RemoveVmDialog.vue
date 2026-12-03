<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import Modal from '../ui/Modal.vue'
import { Button } from '@/components/ui/button'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { applyPlanned } from '../../lib/plan'
import { useToast } from '../../lib/toast'
import type { Vm } from '../../lib/vms'

// Remove a VM: its disk is kept unless the admin chooses otherwise.
const props = defineProps<{ vm: Vm }>()
const emit = defineEmits<{ close: []; removed: [] }>()
const { t } = useI18n()
const toast = useToast()
const choice = ref<'keep' | 'delete'>('keep')
const busy = ref(false)
const err = ref('')

async function review() {
  busy.value = true
  err.value = ''
  try {
    await applyPlanned('vm.remove', { name: props.vm.name, deleteDisk: choice.value === 'delete' }, {
      domain: 'storage', title: t('vmRemove.planTitle', { name: props.vm.name }), actionLabel: t('vmRemove.planAction'),
      danger: true, ...(choice.value === 'delete' ? { confirmText: props.vm.name } : {}),
    })
    toast.success(t('vmRemove.removed', { name: props.vm.name }))
    emit('removed')
    emit('close')
  } catch (e) {
    if (e instanceof Error && e.message) err.value = e.message
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Modal :label="t('vmRemove.title', { name: vm.name })" panel-class="w-full max-w-md" :show-close="false" :prevent-close="busy" @close="emit('close')">
    <div class="border-b border-base-300 px-5 py-4">
      <h3 class="font-semibold text-base-content">{{ t('vmRemove.title', { name: vm.name }) }}</h3>
    </div>
    <div class="space-y-4 p-5">
      <p class="text-sm text-base-content/80">{{ t('vmRemove.body') }}</p>
      <RadioGroup v-model="choice" class="gap-2">
        <label v-for="c in (['keep', 'delete'] as const)" :key="c" class="flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2"
          :class="choice === c ? (c === 'delete' ? 'border-error' : 'border-primary') : 'border-base-300'">
          <RadioGroupItem :value="c" class="mt-0.5" />
          <span class="min-w-0">
            <span class="block text-sm text-base-content">{{ t(c === 'keep' ? 'vmRemove.keepDisk' : 'vmRemove.deleteDisk') }}</span>
            <span v-if="c === 'delete'" class="block text-2xs text-base-content/70">{{ t('vmRemove.deleteHint') }}</span>
            <span v-else class="block font-mono text-2xs text-base-content/70 break-all">{{ vm.disks.filter(d => d.device === 'disk').map(d => d.path).join(', ') }}</span>
          </span>
        </label>
      </RadioGroup>
      <p v-if="err" role="alert" class="status-text text-error"><span class="status-tag">[ERR]</span> {{ err }}</p>
      <div class="flex gap-2 pt-1">
        <Button variant="outline" class="flex-1 justify-center" :disabled="busy" @click="emit('close')">{{ t('vmCreate.cancel') }}</Button>
        <Button variant="destructive" class="flex-1 justify-center" :disabled="busy" @click="review">{{ t('vmCreate.review') }}</Button>
      </div>
    </div>
  </Modal>
</template>
