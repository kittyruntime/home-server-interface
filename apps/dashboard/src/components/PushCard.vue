<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { onMounted, ref } from 'vue'
import { BellRingIcon, BellOffIcon } from '@lucide/vue'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { useToast } from '../lib/toast'
import { trpc } from '../lib/trpc'
import { disablePush, enablePush, pushState, type PushState } from '../lib/push'

// Push notifications on this device: what the bell shows, delivered even with
// HSI closed. On a phone, it may need HSI added to the home screen first.
const { t } = useI18n()
const toast = useToast()
const state = ref<PushState | null>(null)
const busy = ref(false)
const error = ref('')

type Device = { id: string; label: string | null; createdAt: string | Date; endpoint: string }
const devices = ref<Device[]>([])
const here = ref<string | null>(null)

async function loadDevices() {
  try { devices.value = await trpc.push.devices.query() } catch { devices.value = [] }
  try {
    const reg = await navigator.serviceWorker?.getRegistration('/')
    here.value = (await reg?.pushManager.getSubscription())?.endpoint ?? null
  } catch { here.value = null }
}

onMounted(async () => {
  state.value = await pushState().catch(() => 'unsupported' as const)
  await loadDevices()
})

async function remove(d: Device) {
  if (d.endpoint === here.value) await run(disablePush)
  else await trpc.push.removeDevice.mutate({ id: d.id }).catch(e => { error.value = e instanceof Error ? e.message : String(e) })
  await loadDevices()
}

async function run(fn: () => Promise<PushState>) {
  busy.value = true
  error.value = ''
  try { state.value = await fn() } catch (e) { error.value = e instanceof Error ? e.message : String(e) } finally { busy.value = false }
  await loadDevices()
}

async function test() {
  try {
    const { sent } = await trpc.push.test.mutate()
    toast.success(t('push.testSent', { n: sent }))
  } catch (e) { error.value = e instanceof Error ? e.message : String(e) }
}
</script>

<template>
  <div class="space-y-2">
    <h4 class="text-xs font-semibold uppercase tracking-caps text-base-content/70">{{ t('push.title') }}</h4>
    <Card class="block gap-0 px-4 py-3 space-y-2">
      <div class="flex flex-wrap items-center gap-3">
        <component :is="state === 'on' ? BellRingIcon : BellOffIcon" :class="['size-5 shrink-0', state === 'on' ? 'text-success' : 'text-base-content/60']" aria-hidden="true" />
        <p class="min-w-0 flex-1 text-sm text-base-content">{{ state ? t(`push.state.${state}`) : '' }}</p>
        <template v-if="state === 'on'">
          <Button variant="outline" size="sm" :disabled="busy" @click="test">{{ t('push.test') }}</Button>
          <Button variant="ghost" size="sm" :disabled="busy" @click="run(disablePush)">{{ t('push.turnOff') }}</Button>
        </template>
        <Button v-else-if="state === 'off'" size="sm" :disabled="busy" @click="run(enablePush)">{{ t('push.turnOn') }}</Button>
      </div>
      <ul v-if="devices.length" class="divide-y divide-base-300 rounded-field border border-base-300 text-sm">
        <li v-for="d in devices" :key="d.id" class="flex items-center gap-3 px-3 py-2">
          <span class="min-w-0 flex-1 truncate">{{ d.label || t('push.device') }}<span v-if="d.endpoint === here" class="ml-2 text-xs text-base-content/60">{{ t('push.thisDevice') }}</span></span>
          <Button variant="ghost" size="xs" :disabled="busy" :aria-label="t('push.remove', { name: d.label || t('push.device') })" @click="remove(d)">{{ t('push.removeShort') }}</Button>
        </li>
      </ul>
      <p class="text-2xs text-base-content/70">{{ t('push.hint') }}</p>
      <p v-if="error" role="alert" class="status-text text-error"><span class="status-tag">[ERR]</span> {{ error }}</p>
    </Card>
  </div>
</template>
