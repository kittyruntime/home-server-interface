<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, nextTick, ref, useId, watch } from 'vue'
import { PlusIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { nextIndex } from '@/lib/menu-navigation'
import { matchesQuery } from '@/lib/search-match'
import { useAnchoredPopover } from '@/lib/use-anchored-popover'

const { t } = useI18n()

// A button that opens a searchable list and gives back the chosen item.
const props = defineProps<{ items: { id: string; label: string; detail?: string }[]; label: string }>()
const emit = defineEmits<{ add: [id: string] }>()

const listId = useId()
const input = ref<HTMLInputElement | null>(null)
const query = ref('')
const active = ref(-1)

const { floating, open, close, isOpen } = useAnchoredPopover({
  placement: 'bottom-start',
  dismiss: true,
  captureEscape: true,
  closeOnFocusOutside: true,
  onPlaced: () => input.value?.focus({ preventScroll: true }),
})

const filtered = computed(() => {
  return props.items.filter(item => matchesQuery(query.value, item.label, item.detail))
})

watch([query, isOpen], () => { active.value = filtered.value.length > 0 ? 0 : -1 })

function optionId(index: number) {
  return `${listId}-${index}`
}

function toggle(event: MouseEvent) {
  if (isOpen.value) { close(); return }
  query.value = ''
  open(event.currentTarget as HTMLElement)
}

function pick(id: string) {
  emit('add', id)
  close()
}

/* A press on the box's padding or text must not move focus out of the input
   (a modal around it would treat that as leaving, and close the picker). */
function onBoxMousedown(event: MouseEvent) {
  if (event.target !== input.value) event.preventDefault()
}

function onKeydown(event: KeyboardEvent) {
  // Leaving the list by Tab closes it; focus goes back to the trigger first.
  if (event.key === 'Tab') { close(); return }
  if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    event.preventDefault()
    active.value = nextIndex(event.key, active.value, filtered.value.map(() => false))
    void nextTick(() => document.getElementById(optionId(active.value))?.scrollIntoView({ block: 'nearest' }))
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    const item = filtered.value[active.value]
    if (item) pick(item.id)
  }
}
</script>

<template>
  <div class="relative">
    <Button
      variant="ghost"
      size="sm"

      aria-haspopup="listbox"
      :aria-expanded="isOpen"
      :aria-controls="isOpen ? `${listId}-box` : undefined"
      @click="toggle"
    >
      <PlusIcon />
      {{ label }}
    </Button>
    <div
      v-if="isOpen"
      :id="`${listId}-box`"
      :ref="(el) => { floating = el as HTMLElement | null }"
      popover="manual"
      data-dismissable-layer
      @mousedown="onBoxMousedown"
      class="frost text-base-content z-50 w-72 max-w-[calc(100vw-1rem)] rounded-box"
    >
      <div class="border-b border-base-300 p-2">
        <input
          ref="input"
          v-model="query"
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-autocomplete="list"
          :aria-controls="listId"
          :aria-activedescendant="active >= 0 ? optionId(active) : undefined"
          :aria-label="t('ui.shared.AddPicker.search')"
          :placeholder="t('ui.shared.AddPicker.search')"
          class="input input-sm w-full"
          @keydown="onKeydown"
        >
      </div>
      <ul :id="listId" role="listbox" tabindex="-1" class="menu max-h-64 w-full flex-nowrap overflow-y-auto p-1">
        <li v-if="filtered.length === 0" role="none" class="menu-disabled">
          <span class="justify-center">{{ t('ui.shared.AddPicker.noMatches') }}</span>
        </li>
        <li v-for="(item, index) in filtered" :key="item.id" role="none">
          <button
            :id="optionId(index)"
            type="button"
            role="option"
            tabindex="-1"
            :aria-selected="index === active"
            :class="['flex items-center gap-2', index === active ? 'bg-base-content/10' : '']"
            @pointermove="active = index"
            @mousedown.prevent
            @click="pick(item.id)"
          >
            <slot name="lead" :id="item.id" />
            <span class="truncate flex-1">{{ item.label }}</span>
            <span v-if="item.detail" class="max-w-28 shrink-0 truncate text-xs text-base-content/70">{{ item.detail }}</span>
          </button>
        </li>
      </ul>
    </div>
  </div>
</template>
