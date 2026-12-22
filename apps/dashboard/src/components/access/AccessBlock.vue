<script setup lang="ts">
import { useId } from 'vue'
import { Card } from '@/components/ui/card'

defineProps<{ title: string; hint?: string }>()
const id = useId()
</script>

<template>
  <section :aria-labelledby="id">
    <h3 :id="id" class="text-sm font-semibold text-base-content">{{ title }}</h3>
    <p v-if="hint" class="mt-0.5 text-xs text-base-content/70">{{ hint }}</p>
    <Card class="mt-2 block gap-0 overflow-hidden py-0"><slot /></Card>
  </section>
</template>
