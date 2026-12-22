<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { CATEGORIES, categoryOf, type Category } from '../../lib/file-category'

// Narrows a mixed folder to one family of files. Out of the way where there is
// nothing to tell apart.
const props = defineProps<{ entries: { name: string; type: 'dir' | 'file' }[]; modelValue: Category | null }>()
const emit = defineEmits<{ 'update:modelValue': [value: Category | null] }>()
const { t } = useI18n()

const counts = computed(() => {
  const n = new Map<Category, number>()
  for (const e of props.entries) if (e.type === 'file') n.set(categoryOf(e.name), (n.get(categoryOf(e.name)) ?? 0) + 1)
  return CATEGORIES.flatMap(c => n.has(c) ? [{ category: c, count: n.get(c)! }] : [])
})
const files = computed(() => counts.value.reduce((sum, c) => sum + c.count, 0))
const media = computed(() => counts.value.some(c => c.category === 'image' || c.category === 'video' || c.category === 'audio'))
const useful = computed(() => props.modelValue !== null || (media.value && counts.value.length > 1 && files.value >= 8))
</script>

<template>
  <div v-if="useful" role="group" :aria-label="t('media.filter')" class="flex gap-1.5 overflow-x-auto border-b border-base-300 bg-base-100 px-3 py-2 [scrollbar-width:none]" @click.stop>
    <button
      v-for="c in [{ category: null, count: files }, ...counts]" :key="c.category ?? 'all'" type="button" :aria-pressed="modelValue === c.category"
      :class="['shrink-0 rounded-full border px-3 py-1 text-xs outline-none transition-colors focus-visible:ring-3 focus-visible:ring-base-content/30 pointer-coarse:py-2',
               modelValue === c.category ? 'border-base-content/40 bg-base-content/15 font-medium text-base-content' : 'border-base-300 text-base-content/70 hover:border-base-content/40 hover:text-base-content']"
      @click="emit('update:modelValue', modelValue === c.category ? null : c.category)"
    >{{ t(`media.category.${c.category ?? 'all'}`) }} <span class="ml-0.5 tabular-nums opacity-70">{{ c.count }}</span></button>
  </div>
</template>
