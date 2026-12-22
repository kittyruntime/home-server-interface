<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { formatBytes } from '../../lib/file-details'

const props = defineProps<{ usage: { total: number; free: number }; long?: boolean }>()
const { t } = useI18n()
const pct = computed(() => props.usage.total > 0 ? (1 - props.usage.free / props.usage.total) * 100 : 0)
</script>

<template>
  <span class="flex items-center gap-2 text-xs text-base-content/70">
    <progress :class="['progress h-1.5 w-16 shrink-0', pct > 90 ? 'progress-error' : pct > 75 ? 'progress-warning' : '']" :value="pct" max="100" :aria-label="t('files.status.used', { pct: Math.round(pct) })" />
    <span class="truncate tabular-nums">{{ long ? t('files.status.free', { free: formatBytes(usage.free), total: formatBytes(usage.total) }) : t('access.places.free', { free: formatBytes(usage.free) }) }}</span>
  </span>
</template>
