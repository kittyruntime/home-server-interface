<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, onMounted, watch } from 'vue'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { loadZfs, zfs, zfsError } from './zfs-data'
import { spaceBreakdown, type SpaceKey } from './zfs-space'
import { usePageRefresh } from './page-refresh'
import { fmtBytes } from './store'

// Where a dataset's used space goes: one stacked bar of usedby*, with the
// available space and the quota beside it. Read only.
const props = defineProps<{ dataset: string }>()
const emit = defineEmits<{ openSnapshots: [] }>()
const { t } = useI18n()

const ds = computed(() => zfs.value?.datasets.find(d => d.name === props.dataset) ?? null)
const breakdown = computed(() => spaceBreakdown(ds.value?.space))

// Four hues apart in light and dark: the data in the text color, the
// snapshots and the children in two distinct tints, the reservation pale.
const SWATCH: Record<SpaceKey, string> = {
  dataset: 'bg-base-content/70',
  snapshots: 'bg-info',
  children: 'bg-accent',
  refReservation: 'bg-base-content/25',
}

const pctLabel = (pct: number) => (pct < 1 ? t('storage.zfsSpace.underOne') : t('storage.zfsSpace.pct', { pct }))
const ariaLabel = computed(() => breakdown.value?.parts.map(p => `${t(`storage.zfsSpace.${p.key}`)} ${fmtBytes(p.bytes)}`).join(', ') ?? '')

// Read again when the page opens and while it stays open: snapshots come and go.
onMounted(() => void loadZfs())
watch(() => props.dataset, () => void loadZfs())
usePageRefresh(loadZfs)
</script>

<template>
  <section v-if="!zfs && !zfsError" :aria-label="t('storage.zfsSpace.loading')" aria-busy="true">
    <Skeleton class="mb-2 h-3 w-36" />
    <Skeleton class="h-36 w-full rounded-xl" />
  </section>
  <section v-else-if="ds && breakdown" :aria-labelledby="`zfs-space-${dataset}`">
    <h3 :id="`zfs-space-${dataset}`" class="eyebrow mb-2">{{ t('storage.zfsSpace.heading') }}</h3>
    <div class="rounded-xl border border-base-300 bg-base-100 px-4 py-3.5 text-sm">
      <p class="flex items-baseline gap-2">
        <span class="font-figure text-lg font-bold tabular-nums text-base-content">{{ fmtBytes(breakdown.total) }}</span>
        <span class="text-xs text-base-content/70">{{ t('storage.zfsSpace.countedLabel') }}</span>
      </p>
      <div class="mt-2.5 flex h-2 overflow-hidden rounded-full bg-base-300" role="img" :aria-label="ariaLabel">
        <span v-for="(p, i) in breakdown.parts" :key="p.key" class="h-full" :class="[SWATCH[p.key], i > 0 && 'border-l-2 border-base-100']"
          :style="{ flexGrow: p.bytes, flexBasis: 0, minWidth: '4px' }" />
      </div>
      <ul class="mt-3 grid gap-x-8 gap-y-2 @lg/content:grid-cols-2">
        <li v-for="p in breakdown.parts" :key="p.key" class="flex min-w-0 items-center gap-2.5">
          <span aria-hidden="true" class="size-2.5 shrink-0 rounded-[3px]" :class="SWATCH[p.key]" />
          <span class="min-w-0 flex-1 truncate text-base-content/80">{{ t(`storage.zfsSpace.${p.key}`) }}</span>
          <span class="tabular-nums text-base-content">{{ fmtBytes(p.bytes) }}</span>
          <span class="w-11 shrink-0 text-right text-xs tabular-nums text-base-content/70">{{ pctLabel(p.pct) }}</span>
        </li>
      </ul>
      <div v-if="ds.space?.snapshots" class="mt-3 rounded-lg bg-base-200/60 px-3 py-2 text-xs text-base-content/80">
        <p>{{ t('storage.zfsSpace.snapshotsHint') }}</p>
        <Button variant="link" class="mt-1 h-auto p-0 text-xs" @click="emit('openSnapshots')">{{ t('storage.zfsSpace.openSnapshots') }}</Button>
      </div>
      <dl class="mt-3 flex flex-wrap gap-x-8 gap-y-1 border-t border-base-300 pt-3 text-xs">
        <div class="flex gap-2"><dt class="text-base-content/70">{{ t('storage.zfsSpace.available') }}</dt><dd class="tabular-nums text-base-content">{{ fmtBytes(ds.avail) }}</dd></div>
        <div class="flex gap-2"><dt class="text-base-content/70">{{ t('storage.zfsSpace.quota') }}</dt><dd class="tabular-nums text-base-content">{{ ds.quota ? fmtBytes(ds.quota) : t('storage.zfsSpace.noQuota') }}</dd></div>
      </dl>
    </div>
  </section>
</template>
