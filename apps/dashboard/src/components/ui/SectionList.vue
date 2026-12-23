<script setup lang="ts" generic="T extends string">
import { computed } from 'vue'
import { ChevronRightIcon } from '@lucide/vue'
import { groupSections, type SectionNavItem } from './section-nav'

// Many sections on a phone: a page that lists them by group, each opening on a
// page of its own.
const props = defineProps<{ items: SectionNavItem<T>[] }>()
const emit = defineEmits<{ select: [id: T] }>()
const groups = computed(() => groupSections(props.items))
</script>

<template>
  <nav class="space-y-6 p-4 pb-8">
    <section v-for="(group, i) in groups" :key="group.label ?? i">
      <h3 v-if="group.label" class="mb-2 px-1 text-xs font-semibold text-base-content/70">{{ group.label }}</h3>
      <ul class="frost divide-y divide-base-300/60 overflow-hidden rounded-box">
        <li v-for="item in group.items" :key="item.id">
          <button type="button" class="flex min-h-13 w-full items-center gap-3 px-4 text-left text-base outline-none active:bg-base-content/10 focus-visible:bg-base-content/10" @click="emit('select', item.id)">
            <component :is="item.icon" class="size-5 shrink-0 text-base-content/70" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate">{{ item.label }}</span>
            <ChevronRightIcon class="size-4 shrink-0 text-base-content/50" aria-hidden="true" />
          </button>
        </li>
      </ul>
    </section>
  </nav>
</template>
