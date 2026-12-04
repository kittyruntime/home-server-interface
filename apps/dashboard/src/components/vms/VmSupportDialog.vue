<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { CheckIcon, CircleAlertIcon, InfoIcon } from '@lucide/vue'
import Modal from '../ui/Modal.vue'
import { Button } from '@/components/ui/button'
import { applyPlanned } from '../../lib/plan'
import { bridgePending, supportSections, type SupportLine, type VmCaps } from '../../lib/vms'

// What the server supports for VMs, by section, each missing piece with what
// to do; the bridge is made from here when HSI can make it.
const props = defineProps<{ caps: VmCaps }>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
const s = computed(() => supportSections(props.caps))
const busy = ref(false)
const err = ref('')

const hint = (l: SupportLine) => l.hint ? t(`vmSupport.hint.${l.hint}`, { iface: props.caps.network.iface }) : ''

async function createBridge() {
  busy.value = true
  err.value = ''
  try {
    const iface = props.caps.network.iface
    const reply = await applyPlanned('network.bridge', { device: iface }, {
      domain: 'storage', title: t('vmBridge.planTitle', { iface }), actionLabel: t('vmBridge.planAction'),
      notice: t('vmBridge.createHint', { iface }),
    })
    if (typeof reply.checkpoint === 'string') {
      bridgePending.value = { checkpoint: reply.checkpoint, expiresAt: Number(reply.expiresAt) || Date.now() / 1000 + 120 }
      emit('close')
    }
  } catch (e) {
    if (e instanceof Error && e.message) err.value = e.message
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Modal :label="t('vmSupport.title')" panel-class="w-full max-w-lg" :show-close="false" @close="emit('close')">
    <div class="border-b border-base-300 px-5 py-4">
      <h3 class="font-semibold text-base-content">{{ t('vmSupport.title') }}</h3>
      <p class="mt-0.5 text-xs text-base-content/70">{{ s.missing ? t('vmSupport.missing', { n: s.missing }, s.missing) : t('vmSupport.allGood') }}</p>
    </div>
    <div class="max-h-[70vh] space-y-5 overflow-y-auto px-5 py-4">
      <section v-for="sec in (['virtualization', 'network'] as const)" :key="sec">
        <h4 class="eyebrow mb-1.5">{{ t(`vmSupport.section.${sec}`) }}</h4>
        <ul class="divide-y divide-base-300 rounded-lg border border-base-300">
          <li v-for="l in s[sec]" :key="l.key" class="flex items-start gap-3 px-3 py-2.5">
            <CheckIcon v-if="l.ok" class="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
            <CircleAlertIcon v-else class="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
            <span class="min-w-0 flex-1">
              <span class="block text-sm text-base-content">{{ t(`vmSupport.line.${l.key}`) }}</span>
              <span v-if="!l.ok" class="block text-xs text-base-content/70">{{ hint(l) }}</span>
              <span v-else-if="l.key === 'bridge'" class="block text-xs text-base-content/70">{{ t('vmBridge.bridged', { bridge: caps.network.bridge }) }}</span>
            </span>
            <Button v-if="l.key === 'bridge' && !l.ok && caps.network.canBridge" variant="outline" size="xs" class="shrink-0" :disabled="busy" @click="createBridge">
              {{ t('vmBridge.create') }}
            </Button>
          </li>
        </ul>
        <p v-if="sec === 'network' && err" role="alert" class="mt-1.5 status-text text-error"><span class="status-tag">[ERR]</span> {{ err }}</p>
      </section>
      <p v-if="s.container" class="flex items-start gap-2.5 rounded-lg bg-base-200/60 px-3 py-2.5 text-xs text-base-content/80">
        <InfoIcon class="mt-0.5 size-4 shrink-0 text-info" aria-hidden="true" />
        <span>{{ t('vmSupport.line.container', { kind: s.container }) }}. {{ t('vmSupport.containerHint') }}</span>
      </p>
      <section>
        <h4 class="eyebrow mb-1.5">{{ t('vmSupport.section.advanced') }}</h4>
        <p class="text-xs text-base-content/80">{{ t('vms.editHint') }}</p>
      </section>
    </div>
    <div class="flex justify-end border-t border-base-300 px-5 py-3">
      <Button variant="secondary" size="sm" class="min-w-20" @click="emit('close')">{{ t('vmScreen.close') }}</Button>
    </div>
  </Modal>
</template>
