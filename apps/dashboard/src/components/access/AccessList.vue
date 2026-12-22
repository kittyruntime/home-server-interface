<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { XIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import AddPicker from '../ui/AddPicker.vue'
import AccessLead from './AccessLead.vue'
import RightsToggles from './RightsToggles.vue'
import { useToast } from '../../lib/toast'
import { accessTarget, useAccess } from '../../lib/access-store'
import { hasRights, noRights, type Rights, type SubjectType } from '../../lib/access'

// Who reaches a place, or which places a person or a group reaches: only the
// lines with an access, and a button to add one.
const props = defineProps<{ place?: string; user?: string; group?: string }>()
const { t } = useI18n()
const toast = useToast()
const { users, groups, places, own, inherited, setRights } = useAccess()

interface Row {
  key: string; kind: 'user' | 'group' | 'place'; name: string; detail?: string; icon?: string | null
  type: SubjectType; subjectId: string; placeId: string; rights: Rights; given: Rights; via: string[]
}

const rows = computed<Row[]>(() => {
  const line = (type: SubjectType, subjectId: string, placeId: string) => {
    const from = type === 'user' ? inherited(subjectId, placeId) : { rights: noRights(), via: [] }
    return { type, subjectId, placeId, rights: own(type, subjectId, placeId), given: from.rights, via: from.via }
  }
  if (props.place) {
    const placeId = props.place
    return [
      ...groups.value.map(g => ({ key: g.id, kind: 'group' as const, name: g.name, detail: t('access.memberCount', g.members.length), ...line('group', g.id, placeId) })),
      ...users.value.filter(u => !u.isAdmin).map(u => ({ key: u.id, kind: 'user' as const, name: u.username, detail: u.displayName ?? undefined, ...line('user', u.id, placeId) })),
    ]
  }
  const subject: SubjectType = props.group ? 'group' : 'user'
  const id = props.group ?? props.user ?? ''
  return places.value.map(p => ({ key: p.id, kind: 'place' as const, name: p.name, detail: p.path, icon: p.icon, ...line(subject, id, p.id) }))
})
const shown = computed(() => rows.value.filter(r => hasRights(r.rights) || hasRights(r.given)))
const others = computed(() => rows.value.filter(r => !shown.value.includes(r)))

async function save(r: Row, rights: Rights) {
  try { await setRights(r.type, r.subjectId, r.placeId, rights) } catch (e) { toast.error((e as Error).message) }
}
function add(key: string) {
  const r = others.value.find(x => x.key === key)
  if (r) void save(r, { ...noRights(), canRead: true })
}
function open(r: Row) {
  accessTarget.value = { section: `${r.kind}s`, id: r.key }
}
</script>

<template>
  <div class="@container">
    <TransitionGroup v-if="shown.length" tag="ul" name="access-row" class="divide-y divide-base-300">
      <li v-for="r in shown" :key="r.key" class="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5">
        <button type="button" class="group flex min-w-0 flex-1 basis-44 items-center gap-3 rounded-field text-left outline-none focus-visible:ring-3 focus-visible:ring-base-content/30" @click="open(r)">
          <AccessLead :kind="r.kind" :name="r.name" :icon="r.icon" />
          <span class="min-w-0">
            <span class="block truncate text-sm text-base-content group-hover:underline">{{ r.name }}</span>
            <span v-if="r.via.length" class="block truncate text-xs text-base-content/70">{{ t(hasRights(r.rights) ? 'access.ownAndVia' : 'access.via', { groups: r.via.join(', ') }) }}</span>
            <span v-else-if="r.detail" :class="['block truncate text-xs text-base-content/70', r.kind === 'place' && 'font-mono']">{{ r.detail }}</span>
          </span>
        </button>
        <RightsToggles class="order-last @xl:order-none" :rights="r.rights" :inherited="r.given" :via="r.via" :label="t('access.rightsOf', { name: r.name })" @change="v => save(r, v)" />
        <Button
          variant="ghost" size="icon-sm" class="shrink-0 text-base-content/70 hover:text-error" :class="{ invisible: !hasRights(r.rights) }"
          :tooltip="t('access.remove')" :aria-label="t('access.removeOf', { name: r.name })" @click="save(r, noRights())"
        >
          <XIcon aria-hidden="true" />
        </Button>
      </li>
    </TransitionGroup>
    <p v-else class="px-4 py-4 text-sm text-base-content/70">{{ place ? t('access.nobody') : t('access.noPlace') }}</p>
    <div v-if="others.length" class="border-t border-base-300 px-2 py-1.5">
      <AddPicker :items="others.map(r => ({ id: r.key, label: r.name, detail: r.detail }))" :label="place ? t('access.addSubject') : t('access.addPlace')" @add="add">
        <template #lead="{ id }">
          <AccessLead v-for="r in others.filter(o => o.key === id)" :key="r.key" :kind="r.kind" :name="r.name" :icon="r.icon" small />
        </template>
      </AddPicker>
    </div>
  </div>
</template>

<style scoped>
.access-row-enter-active, .access-row-leave-active { transition: opacity var(--dur-base, 180ms) ease; }
.access-row-enter-from, .access-row-leave-to { opacity: 0; }
</style>
