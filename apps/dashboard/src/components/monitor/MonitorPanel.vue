<script setup lang="ts">
import { usePageDetail } from '../../lib/page-title'
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref } from 'vue'
import type { Component } from 'vue'
import { useI18n } from 'vue-i18n'
import { ActivityIcon, ClipboardListIcon, HistoryIcon, ListTreeIcon, TriangleAlertIcon } from '@lucide/vue'
import AppSections from '@/components/ui/AppSections.vue'
import PerformanceSection from './PerformanceSection.vue'
import ProcessesSection from './ProcessesSection.vue'
import AlertsSection from './AlertsSection.vue'
import AuditLogSection from '../AuditLogSection.vue'
import { livePaused } from '../../lib/live-pause'

const { t } = useI18n()

// The chart library is most of this app's weight and only History draws with
// it: its code comes in once the panel shows.
const loadHistory = () => import('./HistorySection.vue')
const HistorySection = defineAsyncComponent(loadHistory)
onMounted(() => { void loadHistory().catch(() => {}) })

type SectionId = 'performance' | 'processes' | 'history' | 'alerts' | 'audit'
const icons: Record<SectionId, Component> = {
  performance: ActivityIcon, processes: ListTreeIcon, history: HistoryIcon, alerts: TriangleAlertIcon, audit: ClipboardListIcon,
}
const active = ref<SectionId>('performance')
/** The owner to open when the overview sends to the Processes section. */
const focus = ref<string | null>(null)
function openProcesses(key: string | null) {
  focus.value = key
  active.value = 'processes'
}
// A pause is for the reading at hand: the next opening is live again.
onUnmounted(() => { livePaused.value = false })
const navItems = computed(() => (Object.keys(icons) as SectionId[]).map(id => ({ id, label: t(`monitor.nav.${id}`), icon: icons[id] })))
usePageDetail('monitor', () => navItems.value.find(n => n.id === active.value)?.label)
</script>

<template>
  <AppSections v-model="active" :items="navItems" :fill="active === 'processes'" @update:model-value="focus = null">
    <PerformanceSection v-if="active === 'performance'" @open-processes="openProcesses" />
    <ProcessesSection v-else-if="active === 'processes'" :focus="focus" />
    <HistorySection v-else-if="active === 'history'" />
    <AlertsSection v-else-if="active === 'alerts'" />
    <AuditLogSection v-else-if="active === 'audit'" />
  </AppSections>
</template>
