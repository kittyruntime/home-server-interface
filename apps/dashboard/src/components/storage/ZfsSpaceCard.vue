<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, onMounted, watch } from 'vue'
import { loadZfs, zfs } from './zfs-data'
import { spaceBreakdown, type SpaceKey } from './zfs-space'
import { fmtBytes } from './store'

// Where a dataset's used space goes: one stacked bar of usedby*, with the
// available space and the quota beside it. Read only.
const props = defineProps<{ dataset: string }>()
const { t } = useI18n()

const ds = computed(() => zfs.value?.datasets.find(d => d.name === props.dataset) ?? null)
const breakdown = computed(() => spaceBreakdown(ds.value?.space))

const SWATCH: Record<SpaceKey, string> = {
  dataset: 'bg-base-content',
  snapshots: 'bg-info',
  children: 'bg-secondary',
  refReservation: 'bg-base-content/30',
}

// Read again each time the page opens: snapshots come and go.
onMounted(() => void loadZfs())
watch(() => props.dataset, () => void loadZfs())
</script>

<template>
  <div v-if="ds && breakdown">
    <h3 class="eyebrow mb-2">{{ t('storage.zfsSpace.heading') }}</h3>
    <div class="rounded-xl border border-base-300 bg-base-100 px-4 py-3 text-sm">
      <p class="text-xs text-base-content/70 tabular-nums">{{ t('storage.zfsSpace.counted', { size: fmtBytes(breakdown.total) }) }}</p>
      <div class="mt-2 flex h-2.5 gap-px overflow-hidden rounded-full bg-base-200" role="img"
        :aria-label="breakdown.parts.map(p => `${t(`storage.zfsSpace.${p.key}`)} ${fmtBytes(p.bytes)}`).join(', ')">
        <span v-for="p in breakdown.parts" :key="p.key" :class="SWATCH[p.key]" :style="{ width: `${(p.bytes / breakdown.total) * 100}%`, minWidth: '3px' }" />
      </div>
      <ul class="mt-3 grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
        <li v-for="p in breakdown.parts" :key="p.key" class="flex items-center gap-2">
          <span aria-hidden="true" class="h-2.5 w-2.5 shrink-0 rounded-sm" :class="SWATCH[p.key]" />
          <span class="flex-1 text-base-content/80">{{ t(`storage.zfsSpace.${p.key}`) }}</span>
          <span class="tabular-nums text-base-content">{{ fmtBytes(p.bytes) }}</span>
          <span class="w-9 text-right tabular-nums text-xs text-base-content/70">{{ p.pct }}%</span>
        </li>
      </ul>
      <p v-if="ds.space?.snapshots" class="mt-3 text-xs text-base-content/70">{{ t('storage.zfsSpace.snapshotsHint') }}</p>
      <dl class="mt-3 flex flex-wrap gap-x-6 gap-y-1 border-t border-base-300 pt-3 text-xs">
        <div class="flex gap-2"><dt class="text-base-content/70">{{ t('storage.zfsSpace.available') }}</dt><dd class="tabular-nums text-base-content">{{ fmtBytes(ds.avail) }}</dd></div>
        <div class="flex gap-2"><dt class="text-base-content/70">{{ t('storage.zfsSpace.quota') }}</dt><dd class="tabular-nums text-base-content">{{ ds.quota ? fmtBytes(ds.quota) : t('storage.zfsSpace.noQuota') }}</dd></div>
      </dl>
    </div>
  </div>
</template>
