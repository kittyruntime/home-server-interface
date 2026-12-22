<script setup lang="ts">
import { useId } from 'vue'
import { Switch } from '@/components/ui/switch'

// A line of a block: what it is, a word on it, then a switch or anything else.
defineProps<{ title: string; hint?: string; modelValue?: boolean; disabled?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>()
const id = useId()
</script>

<template>
  <div class="flex items-center justify-between gap-4 px-4 py-3">
    <div class="min-w-0">
      <p :id="id" class="text-sm text-base-content">{{ title }}</p>
      <p v-if="hint || $slots.hint" class="mt-0.5 text-xs text-base-content/70"><slot name="hint">{{ hint }}</slot></p>
    </div>
    <slot :label-id="id">
      <Switch class="shrink-0" :model-value="modelValue" :disabled="disabled" :aria-labelledby="id" @update:model-value="v => emit('update:modelValue', v === true)" />
    </slot>
  </div>
</template>
