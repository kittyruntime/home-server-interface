<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { trpc } from '../../lib/trpc'
import { formatBytes } from '../../lib/file-details'

// Below the listing (#201): how many items, and how much room is left on the
// disk the current folder lives on; on a ZFS dataset where the account has
// its own quota, that quota instead.
const props = defineProps<{ path: string | null; items: number; selected: number }>()
// The filesystem type of the folder, for the actions that depend on it.
const emit = defineEmits<{ fsType: [type: string | undefined] }>()
const { t } = useI18n()

type Usage = { total: number; free: number; fsType?: string; mountPoint?: string; source?: string }
const usage = ref<Usage | null>(null)
// The account's own quota there, when the folder is on a ZFS dataset that sets one.
const quota = ref<{ used: number; limit: number } | null>(null)
let seq = 0

watch(() => props.path, async path => {
  const mine = ++seq
  if (!path) { usage.value = null; emit('fsType', undefined); return }
  try {
    const [u, q] = await Promise.all([trpc.fs.diskUsage.query({ path }), trpc.fs.quota.query({ path }).catch(() => null)])
    if (mine === seq) {
      usage.value = u
      emit('fsType', u.fsType)
      quota.value = q?.userQuota ? { used: q.userUsed ?? 0, limit: q.userQuota } : null
    }
  } catch {
    if (mine === seq) { usage.value = null; quota.value = null; emit('fsType', undefined) }
  }
}, { immediate: true })

const usedPct = computed(() => usage.value && usage.value.total > 0 ? (1 - usage.value.free / usage.value.total) * 100 : 0)
</script>

<template>
  <div v-if="path" class="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-base-300 bg-base-100 px-3 py-1.5 text-xs text-base-content/70" @click.stop>
    <span class="tabular-nums">
      {{ t('files.status.items', { count: items }) }}<template v-if="selected"> · {{ t('files.status.selected', { count: selected }) }}</template>
    </span>
    <span v-if="quota" class="ml-auto flex items-center gap-2" :title="t('files.status.quotaHint')">
      <progress :class="['progress h-1.5 w-20', quota.used / quota.limit > 0.9 ? 'progress-error' : quota.used / quota.limit > 0.75 ? 'progress-warning' : 'progress-primary']" :value="Math.min(100, quota.used / quota.limit * 100)" max="100" :aria-label="t('files.status.quota', { used: formatBytes(quota.used), limit: formatBytes(quota.limit) })" />
      <span class="tabular-nums">{{ t('files.status.quota', { used: formatBytes(quota.used), limit: formatBytes(quota.limit) }) }}</span>
    </span>
    <span v-else-if="usage" class="ml-auto flex items-center gap-2" :title="usage.mountPoint ? t('files.status.volume', { mount: usage.mountPoint }) : undefined">
      <progress :class="['progress h-1.5 w-20', usedPct > 90 ? 'progress-error' : usedPct > 75 ? 'progress-warning' : 'progress-primary']" :value="usedPct" max="100" :aria-label="t('files.status.used', { pct: Math.round(usedPct) })" />
      <span class="tabular-nums">{{ t('files.status.free', { free: formatBytes(usage.free), total: formatBytes(usage.total) }) }}</span>
    </span>
  </div>
</template>
