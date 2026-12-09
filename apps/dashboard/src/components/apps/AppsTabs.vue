<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { appsView, showAppsView } from '../../lib/apps-view'

// Installed apps or the App Store: in the app's header (or its window's
// title bar), in place of the app's name, never as a row of its own.
withDefaults(defineProps<{ compact?: boolean }>(), { compact: false })
const { t } = useI18n()
function onView(v: unknown) {
  if (v === 'installed' || v === 'store') showAppsView(v)
}
</script>

<template>
  <ToggleGroup type="single" variant="tabs" size="sm" :aria-label="t('ui.apps.AppsPanel.view')" :model-value="appsView" @update:model-value="onView">
    <ToggleGroupItem value="installed" :class="compact ? 'h-6 px-2.5 text-xs' : 'h-6 min-w-24'">{{ t('ui.apps.AppsPanel.installed') }}</ToggleGroupItem>
    <ToggleGroupItem value="store" :class="compact ? 'h-6 px-2.5 text-xs' : 'h-6 min-w-24'">{{ t('ui.apps.AppsPanel.appStore') }}</ToggleGroupItem>
  </ToggleGroup>
</template>
