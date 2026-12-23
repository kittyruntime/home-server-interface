<script setup lang="ts">
import { inject, ref } from 'vue'
import { pageTitleShown } from './page'

// The top of every page of every app: its name, one line on what it is for,
// and what can be done from here. `hint` takes a slot for a line with a link.
defineProps<{ title: string; hint?: string }>()
const elsewhere = inject(pageTitleShown, ref(false))
</script>

<template>
  <header class="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
    <div class="min-w-0 flex-1 basis-64">
      <h2 v-if="!elsewhere" class="flex items-center gap-1.5 text-xl font-semibold tracking-tight text-base-content">{{ title }}<slot name="badge" /></h2>
      <div v-if="hint || $slots.hint" class="mt-1 max-w-prose text-sm text-base-content/70"><slot name="hint">{{ hint }}</slot></div>
    </div>
    <div v-if="$slots.actions" class="flex flex-wrap items-center gap-2"><slot name="actions" /></div>
  </header>
</template>
