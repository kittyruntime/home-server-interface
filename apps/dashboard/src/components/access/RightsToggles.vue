<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import Tip from '../ui/Tip.vue'
import { RIGHT_ICONS } from './icons'
import { RIGHTS, noRights, toggleRight, type Right, type Rights } from '../../lib/access'

// The four rights of one subject in one place. A right a group already gives
// shows as given, with where it comes from: it is taken away in the group.
const props = withDefaults(defineProps<{
  rights: Rights
  inherited?: Rights
  via?: string[]
  /** Who and where, for screen readers. */
  label: string
}>(), { inherited: noRights, via: () => [] })
const emit = defineEmits<{ change: [rights: Rights] }>()
const { t } = useI18n()

const fromGroup = (r: Right) => props.inherited[r] && !props.rights[r]
const hint = (r: Right) => fromGroup(r)
  ? t('access.fromGroup', { groups: props.via.join(', ') })
  : t(`access.rightHint.${r}`)
</script>

<template>
  <div role="group" :aria-label="label" class="flex w-full gap-1 @xl:w-auto @xl:shrink-0">
    <Tip v-for="r in RIGHTS" :key="r" :text="hint(r)">
      <button
        type="button"
        :aria-pressed="rights[r] || inherited[r]"
        :aria-disabled="fromGroup(r) || undefined"
        :aria-label="t(`access.right.${r}`)"
        :class="[
          'inline-flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-field border px-1 py-1.5 text-2xs outline-none transition-colors @xl:h-7 @xl:flex-none @xl:flex-row @xl:gap-1.5 @xl:px-2 @xl:py-0 @xl:text-xs @xl:pointer-coarse:h-10 focus-visible:ring-3 focus-visible:ring-base-content/30',
          rights[r] ? 'border-base-content/40 bg-base-content/15 font-medium text-base-content hover:bg-base-content/20'
          : inherited[r] ? 'cursor-default border-dashed border-base-content/40 text-base-content'
            : 'border-base-300 text-base-content/60 hover:border-base-content/40 hover:text-base-content',
        ]"
        @click="fromGroup(r) || emit('change', toggleRight(rights, r))"
      >
        <component :is="RIGHT_ICONS[r]" class="size-3.5" aria-hidden="true" />
        <span class="max-w-full truncate">{{ t(`access.right.${r}`) }}</span>
      </button>
    </Tip>
  </div>
</template>
