<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { PlusIcon } from '@lucide/vue'
import { Card } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import EmptyState from './ui/EmptyState.vue'
import ErrorState from './ui/ErrorState.vue'
import LoadingState from './ui/LoadingState.vue'
import SearchInput from './ui/SearchInput.vue'
import UserDetailPanel from './UserDetailPanel.vue'
import AccessLead from './access/AccessLead.vue'
import ListRow from './access/ListRow.vue'
import NewUserDialog from './access/NewUserDialog.vue'
import RoleBadges from './access/RoleBadges.vue'
import PageHeader from './ui/PageHeader.vue'
import { useAuth } from '../lib/auth'
import { takeAccessTarget, useAccess } from '../lib/access-store'
import { matchesQuery } from '../lib/search-match'
import { SEARCH_FROM } from '../lib/access'

const { t } = useI18n()
const { isAdmin } = useAuth()
const { users, groups, loaded, loadError, load } = useAccess()

const openId = ref(takeAccessTarget('users'))
const open = computed(() => users.value.find(u => u.id === openId.value))
const adding = ref(false)
const search = ref('')
const shown = computed(() => users.value.filter(u => matchesQuery(search.value, u.username, u.displayName ?? undefined)))
const groupsOf = (id: string) => groups.value.filter(g => g.members.some(m => m.userId === id))

const refresh = () => load(isAdmin.value)
onMounted(refresh)

async function created(id: string | null) {
  adding.value = false
  await refresh()
  openId.value = id
}
</script>

<template>
  <UserDetailPanel v-if="open" :key="open.id" :user="open" @back="openId = null" @reload="refresh" />

  <section v-else class="space-y-5">
    <PageHeader :title="t('settings.nav.users')" :hint="t('access.users.hint')"><template #actions>
      <Button size="sm" @click="adding = true"><PlusIcon aria-hidden="true" />{{ t('access.users.add') }}</Button>
    </template></PageHeader>

    <LoadingState v-if="!loaded && !loadError" variant="block" />
    <ErrorState v-else-if="!loaded" :message="loadError" :retry-label="t('common.retry')" @retry="refresh" />
    <template v-else>
      <SearchInput v-if="users.length >= SEARCH_FROM" v-model="search" :placeholder="t('access.users.search')" class="max-w-sm" />
      <Card v-if="shown.length" class="block gap-0 overflow-hidden py-0">
        <ul class="divide-y divide-base-300">
          <ListRow v-for="u in shown" :key="u.id" @open="openId = u.id">
            <AccessLead kind="user" :name="u.username" />
            <span class="min-w-0 flex-1">
              <span class="flex flex-wrap items-center gap-1.5">
                <span class="truncate text-sm font-medium text-base-content">{{ u.username }}</span>
                <RoleBadges :user="u" />
              </span>
              <span v-if="u.displayName" class="block truncate text-xs text-base-content/70">{{ u.displayName }}</span>
            </span>
            <span class="hidden max-w-60 flex-wrap justify-end gap-1 sm:flex">
              <Badge v-for="g in groupsOf(u.id)" :key="g.id" variant="secondary">{{ g.name }}</Badge>
            </span>
          </ListRow>
        </ul>
      </Card>
      <EmptyState v-else :message="t('access.noMatch')">
        <template #action><Button variant="outline" size="sm" @click="search = ''">{{ t('access.clearSearch') }}</Button></template>
      </EmptyState>
    </template>

    <NewUserDialog v-if="adding" @close="adding = false" @created="created" />
  </section>
</template>
