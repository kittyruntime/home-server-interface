<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { trpc } from '../../lib/trpc'
import { useToast } from '../../lib/toast'
import { bridgePending } from '../../lib/vms'

// A bridge change waiting for its confirmation: on the page until kept or
// undone (without an answer, NetworkManager puts the old settings back).
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const toast = useToast()
const now = ref(Date.now())
const timer = setInterval(() => {
  now.value = Date.now()
  if (bridgePending.value && bridgePending.value.expiresAt * 1000 <= now.value) {
    bridgePending.value = null
    emit('changed')
  }
}, 1000)
onBeforeUnmount(() => clearInterval(timer))
const secondsLeft = computed(() => bridgePending.value ? Math.max(0, Math.round(bridgePending.value.expiresAt - now.value / 1000)) : 0)

async function settle(keep: boolean) {
  const cp = bridgePending.value?.checkpoint
  if (!cp) return
  try {
    if (keep) {
      await trpc.network.confirm.mutate({ checkpoint: cp })
      toast.success(t('vmBridge.kept'))
    } else {
      await trpc.network.rollback.mutate({ checkpoint: cp })
      toast.success(t('vmBridge.undone'))
    }
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e))
  }
  bridgePending.value = null
  emit('changed')
}
</script>

<template>
  <Card v-if="bridgePending" class="block border-warning/40 bg-warning/5 px-4 py-3" role="status">
    <div class="flex flex-wrap items-center gap-3">
      <p class="min-w-0 flex-1 text-sm text-base-content">{{ t('vmBridge.pending', { s: secondsLeft }) }}</p>
      <Button size="sm" @click="settle(true)">{{ t('vmBridge.keep') }}</Button>
      <Button size="sm" variant="outline" @click="settle(false)">{{ t('vmBridge.undo') }}</Button>
    </div>
  </Card>
</template>
