<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { CpuIcon, HardDriveIcon, MemoryStickIcon } from '@lucide/vue'
import Tip from './Tip.vue'
import type { Meter } from '../../lib/usage'

// What a row uses now. In a wide list, one narrow column per figure, always at
// the same place so rows compare at a glance; on a line of text otherwise.
const props = defineProps<{ meters: Meter[]; columns: Meter['key'][]; inline?: boolean }>()
const { t } = useI18n()
const slots = computed(() => props.columns.map(key => ({ key, meter: props.meters.find(m => m.key === key) })))
const ICON = { cpu: CpuIcon, memory: MemoryStickIcon, disk: HardDriveIcon }
</script>

<template>
  <p v-if="inline" v-show="meters.length" class="mt-1 flex flex-wrap gap-x-2.5 gap-y-0.5 text-2xs tabular-nums text-base-content/80 @3xl:hidden">
    <span v-for="m in meters" :key="m.key" class="inline-flex items-center gap-1" :class="m.high && 'text-warning'">
      <component :is="ICON[m.key]" class="size-3 shrink-0 opacity-60" aria-hidden="true" /><span class="sr-only">{{ t(`usage.${m.key}`) }}</span>{{ m.value }}
    </span>
  </p>
  <div v-else class="mr-3 hidden shrink-0 gap-4 @3xl:flex">
    <template v-for="s in slots" :key="s.key">
      <Tip v-if="s.meter" :text="t(s.meter.detail.key, s.meter.detail.params)">
        <div class="w-18">
          <p class="text-2xs text-base-content/60">{{ t(`usage.${s.key}`) }}</p>
          <p class="truncate text-xs tabular-nums text-base-content/90">{{ s.meter.value }}</p>
          <div class="mt-1 h-0.75 overflow-hidden rounded-full bg-base-content/10" aria-hidden="true">
            <div class="h-full origin-left rounded-full transition-transform duration-500 motion-reduce:transition-none" :class="s.meter.high ? 'bg-warning' : 'bg-base-content/45'" :style="{ transform: `scaleX(${s.meter.pct / 100})` }" />
          </div>
        </div>
      </Tip>
      <div v-else class="w-18" />
    </template>
  </div>
</template>
