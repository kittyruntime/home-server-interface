<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ExpandIcon, KeyboardIcon, RotateCwIcon, XIcon } from '@lucide/vue'
import Modal from '../ui/Modal.vue'
import { Button } from '@/components/ui/button'
import { trpc } from '../../lib/trpc'

// The screen of a VM: noVNC over the backend's WebSocket relay, with a
// ticket asked for each connection. Closing it never stops the VM.
const props = defineProps<{ name: string }>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()

const target = ref<HTMLElement | null>(null)
const frame = ref<HTMLElement | null>(null)
const status = ref<'connecting' | 'connected' | 'disconnected'>('connecting')
const reason = ref('')
let rfb: import('@novnc/novnc').default | null = null

async function connect() {
  status.value = 'connecting'
  reason.value = ''
  try {
    const { ticket } = await trpc.vm.consoleTicket.mutate({ name: props.name })
    const { default: RFB } = await import('@novnc/novnc')
    if (!target.value) return
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
    rfb = new RFB(target.value, `${scheme}://${location.host}/vm-console?ticket=${encodeURIComponent(ticket)}`)
    rfb.scaleViewport = true
    rfb.resizeSession = false
    rfb.background = 'transparent'
    rfb.addEventListener('connect', () => { status.value = 'connected'; rfb?.focus() })
    rfb.addEventListener('disconnect', () => { status.value = 'disconnected'; rfb = null })
  } catch (e) {
    status.value = 'disconnected'
    reason.value = e instanceof Error ? e.message : String(e)
  }
}

function fullscreen() {
  void frame.value?.requestFullscreen?.()
}

onMounted(() => void connect())
onBeforeUnmount(() => { rfb?.disconnect(); rfb = null })
</script>

<template>
  <Modal :label="t('vmScreen.title', { name })" panel-class="w-full max-w-6xl" :show-close="false" @close="emit('close')">
    <div class="flex flex-wrap items-center gap-2 border-b border-base-300 px-4 py-2.5">
      <h3 class="min-w-0 flex-1 truncate text-sm font-semibold text-base-content">{{ t('vmScreen.title', { name }) }}</h3>
      <Button variant="ghost" size="sm" :disabled="status !== 'connected'" @click="rfb?.sendCtrlAltDel()">
        <KeyboardIcon aria-hidden="true" />{{ t('vmScreen.ctrlAltDel') }}
      </Button>
      <Button variant="ghost" size="icon-sm" :tooltip="t('vmScreen.fullscreen')" :aria-label="t('vmScreen.fullscreen')" @click="fullscreen">
        <ExpandIcon aria-hidden="true" />
      </Button>
      <Button variant="ghost" size="icon-sm" :tooltip="t('vmScreen.close')" :aria-label="t('vmScreen.close')" @click="emit('close')">
        <XIcon aria-hidden="true" />
      </Button>
    </div>
    <div ref="frame" class="relative aspect-[16/10] max-h-[75vh] w-full bg-black">
      <div ref="target" class="absolute inset-0" />
      <div v-if="status !== 'connected'" class="absolute inset-0 grid place-items-center p-6 text-center">
        <div class="space-y-3 text-sm text-white/80">
          <p>{{ status === 'connecting' ? t('vmScreen.connecting') : t('vmScreen.disconnected') }}</p>
          <p v-if="reason" class="text-xs text-white/60">{{ reason }}</p>
          <Button v-if="status === 'disconnected'" size="sm" variant="outline" class="border-white/40 bg-transparent text-white hover:bg-white/10" @click="connect">
            <RotateCwIcon aria-hidden="true" />{{ t('vmScreen.reconnect') }}
          </Button>
        </div>
      </div>
    </div>
    <p class="px-4 py-2 text-2xs text-base-content/70">{{ t('vmScreen.closeHint') }}</p>
  </Modal>
</template>
