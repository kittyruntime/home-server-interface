<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { ListFilterIcon } from '@lucide/vue'
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuShortcut, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import Tip from '../ui/Tip.vue'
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
  <DropdownMenu v-if="useful">
    <Tip :text="t('media.filter')">
      <DropdownMenuTrigger as-child>
        <Button variant="ghost" size="sm" :aria-label="`${t('media.filter')} : ${t(`media.category.${modelValue ?? 'all'}`)}`"
          :class="['gap-1 px-2 text-xs data-[state=open]:bg-base-200', modelValue ? 'bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary' : 'text-base-content/70 data-[state=open]:text-base-content']">
          <ListFilterIcon aria-hidden="true" />
          <span v-if="modelValue">{{ t(`media.category.${modelValue}`) }}</span>
        </Button>
      </DropdownMenuTrigger>
    </Tip>
    <DropdownMenuContent align="end" class="min-w-44">
      <DropdownMenuRadioGroup :model-value="modelValue ?? 'all'" @update:model-value="v => emit('update:modelValue', v === 'all' ? null : v as Category)">
        <DropdownMenuRadioItem v-for="c in [{ category: 'all', count: files }, ...counts]" :key="c.category" :value="c.category">
          {{ t(`media.category.${c.category}`) }}<DropdownMenuShortcut>{{ c.count }}</DropdownMenuShortcut>
        </DropdownMenuRadioItem>
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
