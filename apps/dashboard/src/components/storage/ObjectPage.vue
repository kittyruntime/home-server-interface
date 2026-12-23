<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { Card } from '@/components/ui/card'
import LoadingState from '../ui/LoadingState.vue'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'

const { t } = useI18n()

// The page of one storage object (#40): a header with the object's name, its
// chips, its key figure and its actions, then Overview / Structure / Activity.

export type ObjectTab = 'overview' | 'structure' | 'activity'

defineProps<{
  title: string
  subtitle?: string
  loading: boolean
  error?: string
  /** The object is not there any more: what to say, and where to go back. */
  gone?: { text: string; back: string }
}>()
const emit = defineEmits<{ back: [] }>()
const tab = defineModel<ObjectTab>('tab', { default: 'overview' })

const TABS: { id: ObjectTab; label: string }[] = [
  { id: 'overview',  label: t('uis.storage.ObjectPage.overview') },
  { id: 'structure', label: t('uis.storage.ObjectPage.structure') },
  { id: 'activity',  label: t('uis.storage.ObjectPage.activity') },
]
</script>

<template>
  <div>
    <LoadingState v-if="loading" />
    <p v-else-if="error" role="alert" class="status-text text-error"><span class="status-tag">[ERR]</span> {{ error }}</p>
    <Card v-else-if="gone" class="block gap-0 py-0 px-4 py-8 text-center text-sm text-base-content/80">
      {{ gone.text }}
      <Button variant="link" class="ml-1 h-auto p-0 text-base-content underline" @click="emit('back')">{{ gone.back }}</Button>
    </Card>

    <template v-else>
      <header class="flex flex-col @2xl/content:flex-row @2xl/content:items-start @2xl/content:justify-between gap-3 mb-4">
        <div class="min-w-0">
          <div class="flex items-center gap-2 flex-wrap">
            <h2 class="text-xl font-semibold tracking-tight text-base-content truncate">{{ title }}</h2>
            <slot name="chips" />
          </div>
          <p v-if="subtitle" class="mt-0.5 font-mono text-xs text-base-content/70 truncate">{{ subtitle }}</p>
          <div class="mt-3"><slot name="figure" /></div>
        </div>
        <div class="flex items-center gap-2 shrink-0"><slot name="actions" /></div>
      </header>

      <Tabs v-model="tab">
        <TabsList :aria-label="$t('ui.storage.ObjectPage.sectionsOfThisPage')" class="mb-4">
          <TabsTrigger v-for="t in TABS" :key="t.id" :value="t.id">{{ t.label }}</TabsTrigger>
        </TabsList>
        <TabsContent value="overview"><slot name="overview" /></TabsContent>
        <TabsContent value="structure"><slot name="structure" /></TabsContent>
        <TabsContent value="activity"><slot name="activity" /></TabsContent>
      </Tabs>
    </template>
  </div>
</template>
