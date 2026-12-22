<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { KeyRoundIcon } from '@lucide/vue'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import EmptyState from './ui/EmptyState.vue'
import ErrorState from './ui/ErrorState.vue'
import LoadingState from './ui/LoadingState.vue'
import SearchInput from './ui/SearchInput.vue'
import AccessCell from './access/AccessCell.vue'
import AccessLead from './access/AccessLead.vue'
import AccessList from './access/AccessList.vue'
import { RIGHT_ICONS } from './access/icons'
import SectionHeader from './access/SectionHeader.vue'
import { useAuth } from '../lib/auth'
import { useNarrow } from '../lib/viewport'
import { matchesQuery } from '../lib/search-match'
import { accessTarget, useAccess } from '../lib/access-store'
import { RIGHTS, SEARCH_FROM, type SubjectType } from '../lib/access'

// Everyone against every place, with what each really gets, groups included.
const { t } = useI18n()
const narrow = useNarrow()
const { isAdmin } = useAuth()
const { users, groups, places, admins, loaded, loadError, load } = useAccess()
const refresh = () => load(isAdmin.value)
onMounted(refresh)

interface Subject { type: SubjectType; id: string; name: string; detail?: string }
const search = ref('')
const all = computed<Subject[]>(() => [
  ...groups.value.map(g => ({ type: 'group' as const, id: g.id, name: g.name, detail: t('access.memberCount', g.members.length) })),
  ...users.value.filter(u => !u.isAdmin).map(u => ({ type: 'user' as const, id: u.id, name: u.username, detail: u.displayName ?? undefined })),
])
const subjects = computed(() => all.value.filter(s => matchesQuery(search.value, s.name, s.detail)))

const chosen = ref('')
const place = computed(() => places.value.find(p => p.id === chosen.value) ?? places.value[0])
</script>

<template>
  <section class="space-y-5">
    <SectionHeader :title="t('settings.nav.permissions')" :hint="narrow ? t('access.overview.hintNarrow') : t('access.overview.hint')" />

    <LoadingState v-if="!loaded && !loadError" variant="block" />
    <ErrorState v-else-if="!loaded" :message="loadError" :retry-label="t('common.retry')" @retry="refresh" />
    <Card v-else-if="!places.length || !all.length" class="block py-0">
      <EmptyState :message="places.length ? t('access.overview.noOne') : t('access.places.none')" :description="places.length ? t('access.overview.noOneHint') : t('access.places.noneHint')">
        <template #icon><KeyRoundIcon aria-hidden="true" /></template>
      </EmptyState>
    </Card>

    <template v-else>
      <!-- A phone has no room for the grid: one place at a time. -->
      <template v-if="narrow">
        <div>
          <label for="access-place" class="mb-1.5 block text-xs text-base-content/70">{{ t('access.overview.place') }}</label>
          <NativeSelect id="access-place" :model-value="place?.id" @update:model-value="v => chosen = String(v)">
            <NativeSelectOption v-for="p in places" :key="p.id" :value="p.id">{{ p.name }}</NativeSelectOption>
          </NativeSelect>
        </div>
        <Card v-if="place" class="block gap-0 overflow-hidden py-0"><AccessList :key="place.id" :place="place.id" /></Card>
      </template>

      <template v-else>
        <SearchInput v-if="all.length >= SEARCH_FROM" v-model="search" :placeholder="t('access.overview.search')" class="max-w-sm" />
        <Card class="block gap-0 overflow-x-auto bg-base-100 py-0">
          <table class="w-full bg-base-100 border-separate border-spacing-0 text-sm">
            <thead>
              <tr>
                <th scope="col" class="sticky left-0 z-10 min-w-44 border-b border-base-300 bg-base-100 px-4 py-3 text-left text-xs font-medium text-base-content/70">{{ t('access.overview.who') }}</th>
                <th v-for="p in places" :key="p.id" scope="col" class="min-w-32 border-b border-base-300 px-2 py-3 text-left font-medium">
                  <button type="button" class="group flex max-w-40 items-center gap-2 rounded-field px-1 text-base-content outline-none focus-visible:ring-3 focus-visible:ring-base-content/30" :title="p.path" @click="accessTarget = { section: 'places', id: p.id }">
                    <AccessLead kind="place" :name="p.name" :icon="p.icon" small /><span class="truncate group-hover:underline">{{ p.name }}</span>
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="s in subjects" :key="s.id" class="group/row">
                <th scope="row" class="sticky left-0 z-10 border-b border-base-300 bg-base-100 px-4 py-2 text-left font-normal group-last/row:border-b-0">
                  <button type="button" class="group flex max-w-52 items-center gap-3 rounded-field text-left outline-none focus-visible:ring-3 focus-visible:ring-base-content/30" @click="accessTarget = { section: `${s.type}s`, id: s.id }">
                    <AccessLead :kind="s.type" :name="s.name" />
                    <span class="min-w-0">
                      <span class="block truncate text-base-content group-hover:underline">{{ s.name }}</span>
                      <span v-if="s.detail" class="block truncate text-xs text-base-content/70">{{ s.detail }}</span>
                    </span>
                  </button>
                </th>
                <td v-for="p in places" :key="p.id" class="border-b border-base-300 px-2 py-2 group-last/row:border-b-0">
                  <AccessCell :id="s.id" :type="s.type" :name="s.name" :place="p" />
                </td>
              </tr>
            </tbody>
          </table>
          <EmptyState v-if="!subjects.length" :message="t('access.noMatch')">
            <template #action><Button variant="outline" size="sm" @click="search = ''">{{ t('access.clearSearch') }}</Button></template>
          </EmptyState>
        </Card>
        <ul class="flex flex-wrap gap-x-5 gap-y-1.5 text-xs text-base-content/70">
          <li v-for="r in RIGHTS" :key="r" class="inline-flex items-center gap-1.5"><component :is="RIGHT_ICONS[r]" class="size-3.5" aria-hidden="true" />{{ t(`access.right.${r}`) }}</li>
          <li class="inline-flex items-center gap-1.5"><span class="h-3.5 w-5 rounded-sm border border-dashed border-base-content/40" aria-hidden="true" />{{ t('access.overview.given') }}</li>
        </ul>
      </template>
      <p class="text-xs text-base-content/70">{{ t('access.overview.admins', { names: admins.map(u => u.username).join(', ') }) }}</p>
    </template>
  </section>
</template>
