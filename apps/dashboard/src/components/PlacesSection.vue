<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { FolderIcon, PlusIcon } from '@lucide/vue'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import EmptyState from './ui/EmptyState.vue'
import ErrorState from './ui/ErrorState.vue'
import LoadingState from './ui/LoadingState.vue'
import SearchInput from './ui/SearchInput.vue'
import AccessLead from './access/AccessLead.vue'
import ListRow from './access/ListRow.vue'
import NewPlaceDialog from './access/NewPlaceDialog.vue'
import PlaceEditor from './access/PlaceEditor.vue'
import PlaceUsage from './access/PlaceUsage.vue'
import PageHeader from './ui/PageHeader.vue'
import { trpc } from '../lib/trpc'
import { useAuth } from '../lib/auth'
import { pendingPlaceAccess } from '../lib/app-focus'
import { takeAccessTarget, useAccess } from '../lib/access-store'
import { matchesQuery } from '../lib/search-match'
import { SEARCH_FROM } from '../lib/access'

const { t } = useI18n()
const { isAdmin } = useAuth()
const { places, perms, loaded, loadError, load } = useAccess()

const openId = ref(takeAccessTarget('places'))
// A place's properties in Files ask for its access (#194).
watch(pendingPlaceAccess, id => {
  if (!id) return
  openId.value = id
  pendingPlaceAccess.value = null
}, { immediate: true })
const open = computed(() => places.value.find(p => p.id === openId.value))
const adding = ref(false)
const search = ref('')
const shown = computed(() => places.value.filter(p => matchesQuery(search.value, p.name, p.path)))

// Besides the administrators, who reach them all.
function access(id: string) {
  const of = perms.value.filter(p => p.placeId === id)
  const groups = of.filter(p => p.subjectType === 'group').length
  const people = of.length - groups
  if (!of.length) return t('access.places.adminsOnly')
  return [groups && t('access.groupCount', groups), people && t('access.userCount', people)].filter(Boolean).join(', ')
}

// Room left on each place's disk (#201): places have no enforced limit, so
// this is what bounds them. A place whose disk is gone shows none.
type Usage = Awaited<ReturnType<typeof trpc.fs.diskUsage.query>>
const usage = ref<Record<string, Usage>>({})
async function refresh() {
  await load(isAdmin.value)
  const results = await Promise.allSettled(places.value.map(p => trpc.fs.diskUsage.query({ path: p.path })))
  usage.value = Object.fromEntries(results.flatMap((r, i) => r.status === 'fulfilled' ? [[places.value[i]!.id, r.value]] : []))
}
onMounted(refresh)

async function created(id: string) {
  adding.value = false
  await load(isAdmin.value)
  openId.value = id
  void refresh()
}
</script>

<template>
  <PlaceEditor v-if="open" :key="open.id" :place="open" :usage="usage[open.id]" @back="openId = null" @reload="load(isAdmin)" />

  <section v-else class="space-y-5">
    <PageHeader :title="t('settings.nav.places')" :hint="t('access.places.hint')"><template #actions>
      <Button v-if="places.length" size="sm" @click="adding = true"><PlusIcon aria-hidden="true" />{{ t('access.places.add') }}</Button>
    </template></PageHeader>

    <LoadingState v-if="!loaded && !loadError" variant="block" />
    <ErrorState v-else-if="!loaded" :message="loadError" :retry-label="t('common.retry')" @retry="refresh" />
    <Card v-else-if="!places.length" class="block py-0">
      <EmptyState :message="t('access.places.none')" :description="t('access.places.noneHint')">
        <template #icon><FolderIcon aria-hidden="true" /></template>
        <template #action><Button size="sm" @click="adding = true"><PlusIcon aria-hidden="true" />{{ t('access.places.first') }}</Button></template>
      </EmptyState>
    </Card>
    <template v-else>
      <SearchInput v-if="places.length >= SEARCH_FROM" v-model="search" :placeholder="t('access.places.search')" class="max-w-sm" />
      <Card v-if="shown.length" class="block gap-0 overflow-hidden py-0">
        <ul class="divide-y divide-base-300">
          <ListRow v-for="p in shown" :key="p.id" @open="openId = p.id">
            <AccessLead kind="place" :name="p.name" :icon="p.icon" />
            <span class="min-w-0 flex-1">
              <span class="block truncate text-sm font-medium text-base-content">{{ p.name }}</span>
              <span class="block truncate font-mono text-xs text-base-content/70">{{ p.path }}</span>
              <span class="mt-0.5 block truncate text-xs text-base-content/70 sm:hidden">{{ access(p.id) }}</span>
            </span>
            <span class="hidden w-48 shrink-0 text-right text-xs text-base-content/70 sm:block">
              <span class="block truncate">{{ access(p.id) }}</span>
              <PlaceUsage v-if="usage[p.id]" :usage="usage[p.id]!" class="mt-1 justify-end" />
            </span>
          </ListRow>
        </ul>
      </Card>
      <EmptyState v-else :message="t('access.noMatch')">
        <template #action><Button variant="outline" size="sm" @click="search = ''">{{ t('access.clearSearch') }}</Button></template>
      </EmptyState>
    </template>

    <NewPlaceDialog v-if="adding" @close="adding = false" @created="created" />
  </section>
</template>
