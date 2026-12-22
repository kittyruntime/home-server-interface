<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import RightsToggles from './RightsToggles.vue'
import { RIGHT_ICONS } from './icons'
import { useToast } from '../../lib/toast'
import { useAccess, type Place } from '../../lib/access-store'
import { hasRights, noRights, RIGHTS, type Rights, type SubjectType } from '../../lib/access'

// What one person or group gets in one place; a click opens the four rights,
// and they stay open while several are changed.
const props = defineProps<{ type: SubjectType; id: string; name: string; place: Place }>()
const { t } = useI18n()
const toast = useToast()
const { own, inherited, setRights } = useAccess()

const rights = computed(() => own(props.type, props.id, props.place.id))
const given = computed(() => props.type === 'user' ? inherited(props.id, props.place.id) : { rights: noRights(), via: [] })
const words = computed(() => RIGHTS.filter(r => rights.value[r] || given.value.rights[r]).map(r => t(`access.right.${r}`)).join(', '))
const onlyGiven = computed(() => !hasRights(rights.value) && hasRights(given.value.rights))

async function save(next: Rights) {
  try { await setRights(props.type, props.id, props.place.id, next) } catch (e) { toast.error((e as Error).message) }
}
</script>

<template>
  <Popover>
    <PopoverTrigger as-child>
      <button
        type="button" :aria-label="t('access.overview.cell', { name, place: place.name, rights: words || t('access.none') })"
        :class="['inline-flex h-8 items-center gap-1.5 rounded-field border border-dashed px-2 outline-none transition-colors hover:bg-base-content/10 focus-visible:ring-3 focus-visible:ring-base-content/30 aria-expanded:bg-base-content/10', onlyGiven ? 'border-base-content/30' : 'border-transparent']"
      >
        <template v-if="words">
          <component :is="RIGHT_ICONS[r]" v-for="r in RIGHTS" :key="r" :class="['size-3.5', rights[r] ? 'text-base-content' : given.rights[r] ? 'text-base-content/70' : 'text-base-content/15']" aria-hidden="true" />
        </template>
        <span v-else class="w-[4.625rem] text-left text-base-content/40" aria-hidden="true">-</span>
      </button>
    </PopoverTrigger>
    <PopoverContent align="start" class="w-80" :aria-label="t('access.rightsOf', { name })">
      <p class="mb-3 text-sm text-base-content"><strong class="font-semibold">{{ name }}</strong> · {{ place.name }}</p>
      <RightsToggles :rights="rights" :inherited="given.rights" :via="given.via" :label="t('access.rightsOf', { name })" @change="save" />
      <p v-if="given.via.length" class="mt-3 text-xs text-base-content/70">{{ t('access.viaLong', { groups: given.via.join(', ') }) }}</p>
    </PopoverContent>
  </Popover>
</template>
