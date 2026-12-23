<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { CpuIcon, HardDriveIcon, MemoryStickIcon } from '@lucide/vue'
import Tip from './Tip.vue'
import type { Meter } from '../../lib/usage'

// What a row uses now, kept quiet: figures alone, the rest in their tooltip,
// a color only for one worth a look. In a wide list each figure has its place,
// so rows compare at a glance; `inline` is the short form of a narrow one.
const props = defineProps<{ meters: Meter[]; columns: Meter['key'][]; inline?: boolean }>()
const { t } = useI18n()
const ICON = { cpu: CpuIcon, memory: MemoryStickIcon, disk: HardDriveIcon }
const slots = computed(() => props.columns.map(key => ({ key, meter: props.meters.find(m => m.key === key) }))
  .filter(s => s.meter || !props.inline))
</script>

<template>
  <div v-if="!inline || slots.length" class="text-2xs tabular-nums text-base-content/60"
    :class="inline ? 'mt-1 flex gap-3 @3xl:hidden' : 'mr-2 hidden shrink-0 gap-3 @3xl:flex'">
    <template v-for="s in slots" :key="s.key">
      <Tip v-if="s.meter" :text="t(s.meter.detail.key, s.meter.detail.params)">
        <span class="inline-flex items-center gap-1 whitespace-nowrap" :class="[!inline && 'w-17', s.meter.high && 'text-warning']">
          <component :is="ICON[s.key]" class="size-3 shrink-0 opacity-70" aria-hidden="true" /><span class="sr-only">{{ t(`usage.${s.key}`) }}</span>{{ s.meter.value }}
        </span>
      </Tip>
      <span v-else class="w-17" />
    </template>
  </div>
</template>
