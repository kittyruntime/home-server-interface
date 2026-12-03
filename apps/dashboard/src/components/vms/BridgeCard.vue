<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { NetworkIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { trpc } from '../../lib/trpc'
import { applyPlanned } from '../../lib/plan'
import { useToast } from '../../lib/toast'
import type { VmList } from '../../lib/vms'

// The bridge VMs on the local network use: offered when the server has none
// and NetworkManager manages its interface; the change is kept only once
// confirmed, as for the IPv4 settings.
const props = defineProps<{ network: VmList['network'] }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const toast = useToast()
const busy = ref(false)
const err = ref('')
const pending = ref<{ checkpoint: string; expiresAt: number } | null>(null)
const now = ref(Date.now())
const timer = setInterval(() => { now.value = Date.now() }, 1000)
onBeforeUnmount(() => clearInterval(timer))
const secondsLeft = computed(() => pending.value ? Math.max(0, Math.round(pending.value.expiresAt - now.value / 1000)) : 0)

async function create() {
  busy.value = true
  err.value = ''
  try {
    const reply = await applyPlanned('network.bridge', { device: props.network.iface }, {
      domain: 'storage', title: t('vmBridge.planTitle', { iface: props.network.iface }), actionLabel: t('vmBridge.planAction'),
      notice: t('vmBridge.createHint', { iface: props.network.iface }),
    })
    if (typeof reply.checkpoint === 'string') pending.value = { checkpoint: reply.checkpoint, expiresAt: Number(reply.expiresAt) || Date.now() / 1000 + 120 }
  } catch (e) {
    if (e instanceof Error && e.message) err.value = e.message
  } finally {
    busy.value = false
  }
}

async function settle(keep: boolean) {
  const cp = pending.value?.checkpoint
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
  pending.value = null
  emit('changed')
}
</script>

<template>
  <Card v-if="pending" class="block border-warning/40 bg-warning/5 px-4 py-3" role="status">
    <div class="flex flex-wrap items-center gap-3">
      <p class="min-w-0 flex-1 text-sm text-base-content">{{ t('vmBridge.pending', { s: secondsLeft }) }}</p>
      <Button size="sm" @click="settle(true)">{{ t('vmBridge.keep') }}</Button>
      <Button size="sm" variant="outline" @click="settle(false)">{{ t('vmBridge.undo') }}</Button>
    </div>
  </Card>
  <Card v-else-if="!network.bridge && network.iface" class="block px-4 py-3">
    <div class="flex flex-wrap items-start gap-x-4 gap-y-3">
      <NetworkIcon class="mt-0.5 size-4 shrink-0 text-base-content/70" aria-hidden="true" />
      <div class="min-w-0 flex-1 basis-64">
        <h3 class="text-sm font-semibold text-base-content">{{ t('vmBridge.title') }}</h3>
        <p class="mt-0.5 text-xs text-base-content/80">{{ t('vmBridge.macvtap', { iface: network.iface }) }}</p>
        <p v-if="network.why === 'unmanaged'" class="mt-1 text-xs text-base-content/70">{{ t('vmBridge.unmanaged', { iface: network.iface }) }}</p>
        <p v-else-if="network.why === 'container'" class="mt-1 text-xs text-base-content/70">{{ t('vmBridge.container') }}</p>
        <p v-if="err" role="alert" class="mt-1 status-text text-error"><span class="status-tag">[ERR]</span> {{ err }}</p>
      </div>
      <Button v-if="network.canBridge" variant="outline" size="sm" class="ml-auto" :disabled="busy" @click="create">{{ t('vmBridge.create') }}</Button>
    </div>
  </Card>
</template>
