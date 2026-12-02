<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { ref } from 'vue'
import Modal from '../ui/Modal.vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { applyPlanned, workerCodeOf } from '../../lib/plan'
import { useToast } from '../../lib/toast'

// Unlocks an encrypted ZFS dataset (and mounts it and its children) or, with
// mountpoint, an encrypted volume (LUKS2); optionally keeps the key on this
// server for the next starts.
const props = defineProps<{ name: string; kept: boolean; mountpoint?: string }>()
const emit = defineEmits<{ close: []; done: [] }>()
const { t } = useI18n()
const toast = useToast()
const passphrase = ref('')
const keep = ref(false)
const busy = ref(false)

async function submit() {
  busy.value = true
  try {
    const [op, target] = props.mountpoint ? ['volume.unlock', { mountpoint: props.mountpoint }] as const : ['zfs.key.load', { name: props.name }] as const
    await applyPlanned(op, { ...target, passphrase: passphrase.value, keep: keep.value }, {
      title: t('storage.crypt.unlockTitle', { name: props.name }), actionLabel: t('storage.crypt.unlock'),
    })
    toast.success(t('storage.crypt.unlocked', { name: props.name }))
    emit('done')
  } catch (e: any) {
    if (e?.message !== '') toast.error(workerCodeOf(e) === 'EKEY' || /incorrect key/i.test(e?.message ?? '') ? t('storage.crypt.wrong') : (e?.message ?? t('ui.storage.Zfs.failed')))
  } finally { busy.value = false }
}
</script>

<template>
  <Modal :label="t('storage.crypt.unlockTitle', { name })" panel-class="w-full max-w-md" @close="emit('close')">
    <template #header>
      <div class="min-w-0">
        <h3 class="text-sm font-semibold text-base-content">{{ t('storage.crypt.unlockTitle', { name }) }}</h3>
        <p class="mt-0.5 text-xs text-base-content/70">{{ t('storage.crypt.unlockHint') }}</p>
      </div>
    </template>
    <form class="space-y-4 p-5" @submit.prevent="submit">
      <label class="block">
        <span class="text-sm font-medium">{{ t('storage.crypt.passphrase') }}</span>
        <Input v-model="passphrase" type="password" autocomplete="current-password" maxlength="512" class="mt-1" autofocus />
      </label>
      <label v-if="!kept" class="flex items-start gap-2 text-sm">
        <input v-model="keep" type="checkbox" class="checkbox checkbox-sm mt-0.5">
        <span>{{ t('storage.crypt.keep') }}<span class="mt-0.5 block text-xs text-base-content/70">{{ t('storage.crypt.keepHint') }}</span></span>
      </label>
      <div class="flex gap-2 pt-1">
        <Button variant="outline" type="button" class="flex-1 justify-center" @click="emit('close')">{{ t('ui.storage.PhysicalDisksSection.cancel') }}</Button>
        <Button type="submit" class="flex-1 justify-center" :disabled="busy || passphrase.length < 8">{{ t('ui.storage.ZfsCreate.review') }}</Button>
      </div>
    </form>
  </Modal>
</template>
