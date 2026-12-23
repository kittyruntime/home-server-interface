<script setup lang="ts">
import { useTemplateRef } from 'vue'

// The page of an app: the same margins and the same width everywhere, in the
// middle of what a wide screen leaves. It scrolls, and is the container its
// content measures (`@2xl/content:`). `fill` gives the height to the content
// instead, for a table that scrolls by itself.
defineProps<{ fill?: boolean }>()
const el = useTemplateRef<HTMLElement>('el')
defineExpose({ el })
</script>

<template>
  <div ref="el" class="@container/content min-h-0 w-full flex-1" :class="fill ? 'flex flex-col' : 'overflow-y-auto'">
    <div class="mx-auto w-full max-w-5xl px-4 py-5 @2xl/content:px-8 @2xl/content:py-7" :class="fill && 'flex min-h-0 flex-1 flex-col'">
      <slot />
    </div>
  </div>
</template>
