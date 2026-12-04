<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { CheckIcon, CircleAlertIcon, InfoIcon } from '@lucide/vue'
import { Card } from '@/components/ui/card'
import { supportLines, type VmCaps } from '../../lib/vms'

// What the server supports for VMs, read from libvirt: folded when nothing
// is missing, open with the missing pieces first (each with what to do).
const props = defineProps<{ caps: VmCaps }>()
const { t } = useI18n()
const lines = computed(() => supportLines(props.caps))
const missing = computed(() => lines.value.filter(l => !l.ok).length)
const hint = (h: string) => h ? t(`vmSupport.hint.${h}`, { iface: props.caps.network.iface, kind: props.caps.container }) : ''
</script>

<template>
  <Card class="block gap-0 py-0">
    <details :open="missing > 0" class="group">
      <summary class="flex cursor-pointer list-none items-center gap-3 px-4 py-3">
        <CircleAlertIcon v-if="missing" class="size-4 shrink-0 text-warning" aria-hidden="true" />
        <CheckIcon v-else class="size-4 shrink-0 text-success" aria-hidden="true" />
        <span class="min-w-0 flex-1">
          <span class="block text-sm font-semibold text-base-content">{{ t('vmSupport.title') }}</span>
          <span class="block text-xs text-base-content/70">{{ missing ? t('vmSupport.missing', { n: missing }, missing) : t('vmSupport.allGood') }}</span>
        </span>
        <span class="text-xs text-base-content/60 group-open:hidden">{{ t('vmSupport.show') }}</span>
      </summary>
      <ul class="divide-y divide-base-300 border-t border-base-300">
        <li v-for="l in lines" :key="l.key" class="flex items-start gap-3 px-4 py-2.5">
          <InfoIcon v-if="l.key === 'container'" class="mt-0.5 size-4 shrink-0 text-info" aria-hidden="true" />
          <CheckIcon v-else-if="l.ok" class="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
          <CircleAlertIcon v-else class="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
          <span class="min-w-0 flex-1">
            <span class="block text-sm text-base-content">{{ t(`vmSupport.line.${l.key}`, { kind: caps.container }) }}</span>
            <span v-if="!l.ok" class="block text-xs text-base-content/70">{{ hint(l.hint) }}</span>
            <span v-else-if="l.key === 'container'" class="block text-xs text-base-content/70">{{ t('vmSupport.containerHint') }}</span>
          </span>
        </li>
      </ul>
    </details>
  </Card>
</template>
