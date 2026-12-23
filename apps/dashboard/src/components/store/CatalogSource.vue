<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { RefreshCwIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { trpc } from '../../lib/trpc'
import { useAuth } from '../../lib/auth'
import CatalogsDialog from './CatalogsDialog.vue'
import { catalogError } from '../../lib/catalog-error'
import { formatDateTime } from '../../lib/format-date'

// Where the App Store's apps come from (#26): the public catalog and the ones
// administrators added, with a check for them. Nothing about what
// anyone browses or installs is sent.
const emit = defineEmits<{ updated: [] }>()
const { t } = useI18n()
const { isAdmin } = useAuth()

// Administrators get the whole of it, others only what is in use.
type Full = Awaited<ReturnType<typeof trpc.catalog.refresh.mutate>>
type Source = Pick<Full, 'source' | 'version' | 'generatedAt' | 'apps'> & Partial<Full>
const info = ref<Source | null>(null)
const checking = ref(false)
const managing = ref(false)
const versions = (s: Source | null) => JSON.stringify([s?.version, s?.others?.map(o => o.version)])

async function load() {
  try { info.value = await trpc.catalog.source.query() as Source } catch { /* keep last */ }
}

async function check() {
  checking.value = true
  try {
    const before = versions(info.value)
    info.value = await trpc.catalog.refresh.mutate()
    if (versions(info.value) !== before) emit('updated')
  } catch (e: unknown) {
    if (info.value) info.value = { ...info.value, error: e instanceof Error ? e.message : String(e) }
  } finally {
    checking.value = false
  }
}

onMounted(load)
</script>

<template>
  <div v-if="info" class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-base-content/70">
    <span>
      {{ info.source === 'online' ? t('store.catalog.online', { date: info.generatedAt ? formatDateTime(info.generatedAt) : '' }) : t('store.catalog.none') }}
    </span>
    <template v-if="isAdmin">
      <span v-if="info.checkedAt">· {{ t('store.catalog.checked', { date: formatDateTime(info.checkedAt) }) }}</span>
      <Button variant="link" size="xs" class="h-auto p-0 text-xs" :disabled="checking" @click="check">
        <RefreshCwIcon :class="['size-3', checking && 'animate-spin']" aria-hidden="true" /> {{ t('store.catalog.check') }}
      </Button>
      <Button variant="link" size="xs" class="h-auto p-0 text-xs" @click="managing = true">{{ info.others?.length ? t('catalogs.manage', { n: info.others.length + 1 }) : t('catalogs.addShort') }}</Button>
      <span v-if="info.error" role="status" class="basis-full text-warning">{{ catalogError(info.error) }}</span>
      <span v-for="c in info.others?.filter(o => o.error)" :key="c.id" role="status" class="basis-full text-warning">{{ c.name }}: {{ catalogError(c.error!) }}</span>
      <span v-if="info.skipped?.length" class="basis-full">
        {{ t('store.catalog.skipped', { count: info.skipped.length, list: info.skipped.map(s => `${s.id} (${s.reason})`).join(', ') }) }}
      </span>
    </template>
    <CatalogsDialog v-if="managing && info.others" :source="info as Full" @close="managing = false" @changed="() => { load(); emit('updated') }" />
  </div>
</template>
