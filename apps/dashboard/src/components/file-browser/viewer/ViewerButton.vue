<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import Tip from '../../ui/Tip.vue'

defineOptions({ inheritAttrs: false })
const props = defineProps<{ label: string; keys?: string; pressed?: boolean; disabled?: boolean; round?: boolean }>()
const { t, te } = useI18n()
// "ArrowLeft" is the key's name for the browser, not for people.
const key = computed(() => props.keys && (te(`media.key.${props.keys}`) ? t(`media.key.${props.keys}`) : props.keys))
</script>

<template>
  <Tip :text="key ? `${label} (${key})` : label">
    <button
      type="button" v-bind="$attrs" :aria-label="label" :aria-keyshortcuts="keys" :aria-pressed="pressed" :disabled="disabled"
      :class="['inline-flex shrink-0 items-center justify-center text-white transition outline-none hover:bg-white/20 focus-visible:ring-3 focus-visible:ring-white/60 disabled:opacity-40 disabled:hover:bg-transparent [&_svg]:size-5',
               round ? 'size-11 rounded-full bg-black/50' : 'size-9 rounded-field pointer-coarse:size-11', pressed && 'bg-white/20']"
    >
      <slot />
    </button>
  </Tip>
</template>
