<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { PlusIcon, UsersIcon } from '@lucide/vue'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import EmptyState from './ui/EmptyState.vue'
import ErrorState from './ui/ErrorState.vue'
import LoadingState from './ui/LoadingState.vue'
import SearchInput from './ui/SearchInput.vue'
import UserAvatar from './UserAvatar.vue'
import GroupEditor from './GroupEditor.vue'
import AccessLead from './access/AccessLead.vue'
import ListRow from './access/ListRow.vue'
import NewGroupDialog from './access/NewGroupDialog.vue'
import PageHeader from './ui/PageHeader.vue'
import { useAuth } from '../lib/auth'
import { takeAccessTarget, useAccess } from '../lib/access-store'
import { matchesQuery } from '../lib/search-match'
import { SEARCH_FROM } from '../lib/access'

const { t } = useI18n()
const { isAdmin } = useAuth()
const { users, groups, perms, loaded, loadError, load } = useAccess()

const openId = ref(takeAccessTarget('groups'))
const open = computed(() => groups.value.find(g => g.id === openId.value))
const adding = ref(false)
const search = ref('')
const shown = computed(() => groups.value.filter(g => matchesQuery(search.value, g.name)))
const membersOf = (g: { members: { userId: string }[] }) => users.value.filter(u => g.members.some(m => m.userId === u.id))
const placeCount = (id: string) => perms.value.filter(p => p.subjectType === 'group' && p.subjectId === id).length

const refresh = () => load(isAdmin.value)
onMounted(refresh)

async function created(id: string) {
  adding.value = false
  await refresh()
  openId.value = id
}
</script>

<template>
  <GroupEditor v-if="open" :key="open.id" :group="open" @back="openId = null" @reload="refresh" />

  <section v-else class="space-y-5">
    <PageHeader :title="t('settings.nav.groups')" :hint="t('access.groups.hint')"><template #actions>
      <Button v-if="groups.length" size="sm" @click="adding = true"><PlusIcon aria-hidden="true" />{{ t('access.groups.add') }}</Button>
    </template></PageHeader>

    <LoadingState v-if="!loaded && !loadError" variant="block" />
    <ErrorState v-else-if="!loaded" :message="loadError" :retry-label="t('common.retry')" @retry="refresh" />
    <Card v-else-if="!groups.length" class="block py-0">
      <EmptyState :message="t('access.groups.none')" :description="t('access.groups.noneHint')">
        <template #icon><UsersIcon aria-hidden="true" /></template>
        <template #action><Button size="sm" @click="adding = true"><PlusIcon aria-hidden="true" />{{ t('access.groups.first') }}</Button></template>
      </EmptyState>
    </Card>
    <template v-else>
      <SearchInput v-if="groups.length >= SEARCH_FROM" v-model="search" :placeholder="t('access.groups.search')" class="max-w-sm" />
      <Card v-if="shown.length" class="block gap-0 overflow-hidden py-0">
        <ul class="divide-y divide-base-300">
          <ListRow v-for="g in shown" :key="g.id" @open="openId = g.id">
            <AccessLead kind="group" :name="g.name" />
            <span class="min-w-0 flex-1">
              <span class="block truncate text-sm font-medium text-base-content">{{ g.name }}</span>
              <span class="block truncate text-xs text-base-content/70">{{ t('access.memberCount', g.members.length) }} · {{ t('access.placeCount', placeCount(g.id)) }}</span>
            </span>
            <span class="hidden gap-1 sm:flex" aria-hidden="true">
              <UserAvatar v-for="u in membersOf(g).slice(0, 4)" :key="u.id" :username="u.username" class="size-6 text-2xs" />
              <span v-if="g.members.length > 4" class="inline-flex size-6 items-center justify-center rounded-full bg-base-300 text-2xs text-base-content">+{{ g.members.length - 4 }}</span>
            </span>
          </ListRow>
        </ul>
      </Card>
      <EmptyState v-else :message="t('access.noMatch')">
        <template #action><Button variant="outline" size="sm" @click="search = ''">{{ t('access.clearSearch') }}</Button></template>
      </EmptyState>
    </template>

    <NewGroupDialog v-if="adding" @close="adding = false" @created="created" />
  </section>
</template>
