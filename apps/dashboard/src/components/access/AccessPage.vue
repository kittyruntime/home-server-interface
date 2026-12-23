<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { ChevronLeftIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'

// The page of one user, group or place: back, who or what it is, its blocks.
defineProps<{ title: string; subtitle?: string; mono?: boolean; back: string }>()
const emit = defineEmits<{ back: [] }>()
const { t } = useI18n()
</script>

<template>
  <div class="space-y-6">
    <header class="flex items-center gap-3">
      <Button variant="ghost" size="icon-sm" class="-ml-2 shrink-0" :tooltip="back" :aria-label="back" @click="emit('back')">
        <ChevronLeftIcon aria-hidden="true" />
      </Button>
      <slot name="lead" />
      <div class="min-w-0 flex-1">
        <h2 class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xl font-semibold tracking-tight text-base-content">
          <span class="min-w-0 truncate">{{ title }}</span><slot name="badges" />
        </h2>
        <p v-if="subtitle" :class="['truncate text-xs text-base-content/70', mono && 'font-mono']">{{ subtitle }}</p>
      </div>
      <slot name="actions" />
    </header>
    <slot />
    <p v-if="$slots.foot" class="text-xs text-base-content/70"><slot name="foot" /></p>
    <span class="sr-only" aria-live="polite">{{ t('access.opened', { name: title }) }}</span>
  </div>
</template>
