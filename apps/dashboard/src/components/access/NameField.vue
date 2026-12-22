<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { CheckIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import BusyLabel from '../ui/BusyLabel.vue'

// A name edited in place: Save shows once it differs, Enter saves, Escape
// puts the saved one back.
const props = defineProps<{ label: string; value: string; placeholder?: string; hint?: string; optional?: boolean; maxlength?: number; save: (value: string) => Promise<void> }>()
const { t } = useI18n()
const id = useId()
const draft = ref(props.value)
const busy = ref(false)
const error = ref('')
const done = ref(false)
let timer: ReturnType<typeof setTimeout> | undefined
watch(() => props.value, v => { draft.value = v })
const changed = computed(() => draft.value.trim() !== props.value && (props.optional || !!draft.value.trim()))

async function submit() {
  if (!changed.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    await props.save(draft.value.trim())
    done.value = true
    clearTimeout(timer)
    timer = setTimeout(() => { done.value = false }, 2000)
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    busy.value = false
  }
}
function reset() { draft.value = props.value; error.value = '' }
</script>

<template>
  <form class="px-4 py-3" @submit.prevent="submit">
    <label :for="id" class="mb-1.5 block text-xs text-base-content/70">{{ label }}</label>
    <div class="flex items-center gap-2">
      <Input :id="id" v-model="draft" class="max-w-sm" :placeholder="placeholder" :maxlength="maxlength ?? 64" autocomplete="off" @keydown.esc="changed && ($event.stopPropagation(), reset())" />
      <Button v-if="changed || busy" type="submit" size="sm" :disabled="busy"><BusyLabel :busy="busy">{{ t('common.save') }}</BusyLabel></Button>
      <span v-else-if="done" role="status" class="inline-flex items-center gap-1 text-xs text-success"><CheckIcon class="size-3.5" aria-hidden="true" />{{ t('access.saved') }}</span>
    </div>
    <p v-if="hint" class="mt-1.5 text-xs text-base-content/70">{{ hint }}</p>
    <p v-if="error" role="alert" class="mt-1.5 text-xs text-error">{{ error }}</p>
  </form>
</template>
