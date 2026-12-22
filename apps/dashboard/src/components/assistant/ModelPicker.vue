<script setup lang="ts">
import { computed, nextTick, ref, useId } from 'vue'
import { useI18n } from 'vue-i18n'
import { XIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

// The models people may pick besides the default one: removable chips, and an
// input that suggests the provider's own list. Enter or Add keeps the typed id.

const props = defineProps<{
  modelValue: string[]
  suggestions: string[]
  /** The default model: always allowed, so never listed here. */
  exclude: string
}>()
const emit = defineEmits<{ 'update:modelValue': [value: string[]] }>()
const { t } = useI18n()

const uid = useId()
const draft = ref('')

const root = ref<HTMLElement | null>(null)

const options = computed(() => props.suggestions.filter(m => m !== props.exclude.trim() && !props.modelValue.includes(m)))

function add() {
  const m = draft.value.trim()
  draft.value = ''
  if (!m || m === props.exclude.trim() || props.modelValue.includes(m)) return
  emit('update:modelValue', [...props.modelValue, m])
}

// The button pressed goes away with its model: the keyboard moves on to the
// next one, or to the input after the last.
async function remove(m: string) {
  const at = props.modelValue.indexOf(m)
  emit('update:modelValue', props.modelValue.filter(x => x !== m))
  await nextTick()
  const buttons = root.value?.querySelectorAll<HTMLElement>('li button') ?? []
  ;(buttons[Math.min(at, buttons.length - 1)] ?? root.value?.querySelector<HTMLElement>('input'))?.focus()
}
</script>

<template>
  <div ref="root">
    <ul v-if="modelValue.length" class="mb-2 flex flex-wrap gap-1.5">
      <li v-for="m in modelValue" :key="m" class="inline-flex max-w-full items-center gap-1 rounded-md border border-base-300 bg-base-200/60 py-0.5 pl-2 pr-0.5">
        <span class="truncate font-mono text-xs text-base-content">{{ m }}</span>
        <button
          type="button"
          class="inline-flex size-5 shrink-0 items-center justify-center rounded text-base-content/70 hover:bg-base-300 hover:text-base-content focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
          :aria-label="t('assistant.settings.removeModel', { model: m })"
          @click="remove(m)"
        >
          <XIcon class="size-3.5" aria-hidden="true" />
        </button>
      </li>
    </ul>
    <div class="flex items-center gap-2">
      <Input
        v-model="draft" :list="`${uid}-list`" :aria-label="t('assistant.settings.addModelLabel')"
        :placeholder="t('assistant.settings.modelPlaceholder')" autocomplete="off" spellcheck="false"
        class="min-w-0 flex-1 px-3 py-1.5 text-sm font-mono" @keydown.enter.prevent="add"
      />
      <datalist :id="`${uid}-list`">
        <option v-for="m in options" :key="m" :value="m" />
      </datalist>
      <Button type="button" size="sm" variant="outline" :disabled="!draft.trim()" @click="add">{{ t('assistant.settings.addModel') }}</Button>
    </div>
  </div>
</template>
