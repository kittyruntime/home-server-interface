<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { BugIcon, LightbulbIcon } from '@lucide/vue'
import { REPO_URL } from '../lib/project'

// Where to report a problem or share an idea. Kept quiet on purpose.
const { t } = useI18n()
const links = [
  { key: 'issue', href: `${REPO_URL}/issues/new`, icon: BugIcon },
  { key: 'idea', href: `${REPO_URL}/discussions`, icon: LightbulbIcon },
]
</script>

<template>
  <nav class="flex flex-wrap items-center gap-x-4 gap-y-1" :aria-label="t('whatsNew.links.label')">
    <a
      v-for="l in links" :key="l.key" :href="l.href" target="_blank" rel="noopener noreferrer"
      class="inline-flex items-center gap-1.5 py-1 text-xs text-base-content/70 hover:text-base-content hover:underline"
    >
      <component :is="l.icon" class="size-3.5" aria-hidden="true" />{{ t(`whatsNew.links.${l.key}`) }}
    </a>
  </nav>
</template>
