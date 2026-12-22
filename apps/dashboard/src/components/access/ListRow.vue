<script setup lang="ts">
import { ChevronRightIcon } from '@lucide/vue'

// A line that opens a page: the whole of it is the button.
defineEmits<{ open: [] }>()
</script>

<template>
  <li>
    <button type="button" class="flex w-full items-center gap-3 px-4 py-3 text-left outline-none transition-colors hover:bg-base-content/5 focus-visible:bg-base-content/5 focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-base-content/30" @click="$emit('open')">
      <slot />
      <ChevronRightIcon class="size-4 shrink-0 text-base-content/50" aria-hidden="true" />
    </button>
  </li>
</template>
