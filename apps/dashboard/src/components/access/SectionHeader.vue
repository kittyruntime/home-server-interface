<script setup lang="ts">
defineProps<{ title: string; hint: string }>()
</script>

<template>
  <header class="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
    <div class="min-w-0 flex-1 basis-56">
      <h2 class="text-lg font-semibold text-base-content">{{ title }}</h2>
      <p class="mt-0.5 max-w-prose text-sm text-base-content/70">{{ hint }}</p>
    </div>
    <slot />
  </header>
</template>
