<script setup lang="ts">
import PageHeader from '../ui/PageHeader.vue'
import { useI18n } from 'vue-i18n'
import { Card } from '@/components/ui/card'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { formatDateTime } from '../../lib/format-date'
import { ref, computed, onMounted } from 'vue'
import { trpc } from '../../lib/trpc'
import { useDesktop } from '../../lib/desktop'
import { useConfirm } from '../../lib/confirm'
import { alertText } from '../../lib/alert-text'
import { useAlerts } from '../../composables/useAlerts'
import LoadingState from '../ui/LoadingState.vue'
import ErrorState from '../ui/ErrorState.vue'
import { Button } from '@/components/ui/button'

const { t } = useI18n()

type Alert = { id: string; source: string; target: string; message: string; severity?: string; lastSeenAt: string | Date }

const loading = ref(true)
const error   = ref('')
const alerts  = ref<Alert[]>([])

const { openApp } = useDesktop()
const { confirm } = useConfirm()
// Shared alert state behind the sidebar/dock badges: refreshed after clearing
// so the badges update immediately instead of at the next 60 s poll.
const { refresh: refreshBadges } = useAlerts()
const clearing = ref(false)
const clearError = ref('')

async function clearOne(a: Alert) {
  clearError.value = ''
  try {
    await trpc.alert.clear.mutate({ id: a.id })
    alerts.value = alerts.value.filter(x => x.id !== a.id)
    void refreshBadges()
  } catch (e: any) {
    clearError.value = e?.message ?? t('uis.monitor.AlertsSection.failedToClearTheAlert')
  }
}

async function clearAll() {
  if (!await confirm(
    t('uis.monitor.AlertsSection.clearAllAlertsAlertsWhose', { p0: alerts.value.length }),
    { confirmLabel: t('uis.monitor.AlertsSection.clearAll') },
  )) return
  clearing.value = true
  clearError.value = ''
  try {
    await trpc.alert.clearAll.mutate()
    alerts.value = []
    void refreshBadges()
  } catch (e: any) {
    clearError.value = e?.message ?? t('uis.monitor.AlertsSection.failedToClearAlerts')
  } finally {
    clearing.value = false
  }
}

// Source filter: 'all' or a source prefix like 'storage.'. The list of known
// prefixes is derived from the alerts themselves so future checkers (#12) show
// up without touching this component.
const sourceFilter = ref<string>('all')
const sourcePrefixes = computed(() =>
  [...new Set(alerts.value.map(a => a.source.split('.')[0] + '.'))].sort(),
)
const filteredAlerts = computed(() =>
  sourceFilter.value === 'all'
    ? alerts.value
    : alerts.value.filter(a => a.source.startsWith(sourceFilter.value)),
)

const isCritical = (a: Alert) => a.severity === 'critical' || /critical/i.test(a.message) || a.source === 'storage.raid'

async function load() {
  loading.value = true
  error.value = ''
  try {
    alerts.value = await trpc.alert.list.query() as Alert[]
  } catch (e: any) {
    error.value = e?.message ?? t('uis.monitor.AlertsSection.failedToLoadAlerts')
  } finally {
    loading.value = false
  }
}

onMounted(load)
</script>

<template>
  <div>
    <PageHeader :title="t('ui.monitor.AlertsSection.alerts')">
      <template #hint>
        {{ t('ui.monitor.AlertsSection.backgroundHealthChecksSampledEvery') }}
        <Button variant="link" @click="openApp('settings', 'alerting')" class="h-auto p-0 hover:text-base-content">{{ t('ui.monitor.AlertsSection.settingsAlertThresholds') }}</Button>.
      </template>
    </PageHeader>

    <LoadingState v-if="loading" />
    <ErrorState v-else-if="error" :message="error" :retry-label="t('ui.monitor.AlertsSection.retry')" @retry="load" />

    <Card v-else class="block gap-0 py-0 overflow-hidden">
      <div class="px-4 py-3 border-b border-base-300 flex items-center justify-between gap-3">
        <span class="text-2xs font-semibold uppercase tracking-caps text-base-content/70">
          {{ t('uip.monitor.AlertsSection.active', { p0: filteredAlerts.length }) }}
        </span>
        <div class="flex items-center gap-3">
          <NativeSelect
            v-if="sourcePrefixes.length > 1"
            :model-value="sourceFilter"
            wrapper-class="w-auto"
            class="select-sm w-auto text-xs"
            :aria-label="t('ui.monitor.AlertsSection.filterBySource')"
            @update:model-value="sourceFilter = String($event)"
          >
            <NativeSelectOption value="all">{{ t('ui.monitor.AlertsSection.allSources') }}</NativeSelectOption>
            <NativeSelectOption v-for="p in sourcePrefixes" :key="p" :value="p">{{ p.replace(/\.$/, '') }}</NativeSelectOption>
          </NativeSelect>
          <Button variant="ghost" size="xs" v-if="alerts.length" type="button" :disabled="clearing" @click="clearAll">
            {{ clearing ? t('texts.clearing') : t('texts.clearAll') }}
          </Button>
        </div>
      </div>
      <p v-if="clearError" role="alert" class="px-4 py-2 status-text text-error"><span class="status-tag">[ERR]</span> {{ clearError }}</p>
      <div v-if="!filteredAlerts.length" class="px-4 py-6 text-sm text-base-content/70 text-center">
        {{ t('ui.monitor.AlertsSection.noActiveAlerts') }}
      </div>
      <div v-else class="divide-y divide-base-300">
        <div v-for="a in filteredAlerts" :key="a.id" class="px-4 py-3 flex items-start gap-3">
          <span
            class="mt-1 w-1.5 h-1.5 rounded-full shrink-0"
            :class="isCritical(a) ? 'bg-error' : 'bg-warning'"
          />
          <div class="min-w-0 flex-1">
            <div class="text-sm text-base-content font-mono truncate">{{ a.target }}</div>
            <div class="text-xs text-base-content/70 mt-0.5">{{ alertText(a.message) }}</div>
          </div>
          <span class="text-2xs uppercase tracking-caps text-base-content/70 shrink-0 mt-0.5">{{ a.source.split('.')[0] }}</span>
          <div class="text-2xs text-base-content/70 shrink-0 tabular-nums">{{ formatDateTime(a.lastSeenAt) }}</div>
          <Button variant="ghost" size="xs" type="button" class="shrink-0 -my-0.5" :tooltip="t('ui.monitor.AlertsSection.clearThisAlert')" @click="clearOne(a)">{{ t('ui.monitor.AlertsSection.clear') }}</Button>
        </div>
      </div>
    </Card>
  </div>
</template>
