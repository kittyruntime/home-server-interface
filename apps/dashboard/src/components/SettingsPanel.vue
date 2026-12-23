<script setup lang="ts">
import { usePageDetail } from '../lib/page-title'
import { useI18n } from 'vue-i18n'
import AppPage from '@/components/ui/AppPage.vue'
import { pageTitleShown } from '@/components/ui/page'
import SectionNav from '@/components/ui/SectionNav.vue'
import SectionList from '@/components/ui/SectionList.vue'
import { Button } from '@/components/ui/button'
import { useMediaQuery } from '@vueuse/core'
import { useRoute, useRouter } from 'vue-router'
import { ArchiveRestoreIcon, BellIcon, BotIcon, BrickWallIcon, ChevronLeftIcon, CircleUserRoundIcon, DatabaseBackupIcon, FolderKeyIcon, KeyRoundIcon, LogInIcon, NetworkIcon, RefreshCwIcon, SatelliteDishIcon, ShieldLockIcon, TriangleAlertIcon, UserRoundGroupIcon, UsersIcon } from '@lucide/vue'
import { ref, computed, provide, watch } from 'vue'
import type { Component } from 'vue'
import { useAuth } from '../lib/auth'
import { accessTarget } from '../lib/access-store'
import ProfileSection from './ProfileSection.vue'
import UserListPanel from './UserListPanel.vue'
import PlacesSection from './PlacesSection.vue'
import GroupsSection from './GroupsSection.vue'
import UpdateSection from './UpdateSection.vue'
import PermissionsSection from './PermissionsSection.vue'
import BackupSection from './BackupSection.vue'
import DataBackupSection from './DataBackupSection.vue'
import AlertingSection from './AlertingSection.vue'
import NotificationsSection from './NotificationsSection.vue'
import SecureAccessSection from './SecureAccessSection.vue'
import TelemetrySection from './TelemetrySection.vue'
import NetworkSection from './NetworkSection.vue'
import FirewallSection from './FirewallSection.vue'
import AiAccessSection from './AiAccessSection.vue'
import LoginPageSection from './LoginPageSection.vue'

const { t } = useI18n()

const { isAdmin, isUserManager } = useAuth()

type SectionId = 'profile' | 'ai' | 'users' | 'places' | 'permissions' | 'groups' | 'updates' | 'alerting' | 'notifications' | 'secure' | 'network' | 'firewall' | 'login' | 'telemetry' | 'backups' | 'data-backups'

const props = defineProps<{ focusSection?: SectionId | null }>()

type Group = 'account' | 'access' | 'system' | 'backup'

interface NavItem {
  id: SectionId
  label: string
  show: () => boolean
  group?: Group
}

const nav: NavItem[] = [
  { id: 'profile',     label: 'profile',  show: () => true,  group: 'account' },
  { id: 'ai',          label: 'ai',     show: () => true, group: 'account' },
  // Access control: who can reach what. Users is grouped here even though it's
  // gated on isUserManager (not isAdmin like the rest): a user manager
  // without full admin still needs it alongside the places/perms they manage.
  { id: 'users',       label: 'users',       show: () => isUserManager.value, group: 'access' },
  { id: 'places',      label: 'places',      show: () => isAdmin.value, group: 'access' },
  { id: 'permissions', label: 'permissions', show: () => isAdmin.value, group: 'access' },
  { id: 'groups',      label: 'groups',      show: () => isAdmin.value, group: 'access' },
  { id: 'alerting',    label: 'alerting', show: () => isAdmin.value, group: 'system' },
  { id: 'notifications', label: 'notifications', show: () => isAdmin.value, group: 'system' },
  { id: 'secure',      label: 'secure', show: () => isAdmin.value, group: 'system' },
  { id: 'network',     label: 'network',     show: () => isAdmin.value, group: 'system' },
  { id: 'firewall',    label: 'firewall',    show: () => isAdmin.value, group: 'system' },
  { id: 'login',       label: 'login',       show: () => isAdmin.value, group: 'system' },
  { id: 'updates',     label: 'updates',     show: () => isAdmin.value, group: 'system' },
  { id: 'telemetry',   label: 'telemetry',   show: () => isAdmin.value, group: 'system' },
  { id: 'backups',     label: 'backups', show: () => isAdmin.value, group: 'backup' },
  { id: 'data-backups', label: 'dataBackups', show: () => isAdmin.value, group: 'backup' },
]

const visibleNav = computed(() => nav.filter(n => n.show()))

const active = ref<SectionId>(props.focusSection ?? 'profile')

// On a phone, Settings opens on the list of its sections, and each is a page
// after it: in the URL (?section=), so the back button returns to the list.
const phone = useMediaQuery('(max-width: 639px)')
// The bar above already names the section.
provide(pageTitleShown, phone)
const route = useRoute()
const router = useRouter()
const isSection = (v: unknown): v is SectionId => visibleNav.value.some(n => n.id === v)
const listing = computed(() => phone.value && !isSection(route.query.section))

function open(id: SectionId, replace = false) {
  active.value = id
  if (!phone.value || route.query.section === id) return
  const to = { query: { ...route.query, app: 'settings', section: id } }
  void (replace ? router.replace(to) : router.push(to))
}
function backToList() {
  // The list is the page before, unless a link led straight here.
  if (cameFromList.value) { router.back(); return }
  const { section: _section, ...query } = route.query
  void router.replace({ query })
}
const cameFromList = ref(false)
function openFromList(id: SectionId) {
  cameFromList.value = true
  open(id)
}
watch(() => route.query.section, s => {
  if (isSection(s)) active.value = s
  else cameFromList.value = false
}, { immediate: true })

watch(() => props.focusSection, s => { if (s) open(s) })

// A link from one access screen to a page of another.
watch(accessTarget, target => { if (target) open(target.section) })

function focusOn(section: SectionId) {
  open(section)
}

defineExpose({ focusOn })

const ICONS: Record<SectionId, Component> = {
  'profile': CircleUserRoundIcon, 'ai': BotIcon, 'users': UsersIcon, 'places': FolderKeyIcon,
  'permissions': KeyRoundIcon, 'groups': UserRoundGroupIcon, 'alerting': TriangleAlertIcon,
  'notifications': BellIcon, 'secure': ShieldLockIcon, 'network': NetworkIcon, 'firewall': BrickWallIcon, 'login': LogInIcon, 'updates': RefreshCwIcon, 'telemetry': SatelliteDishIcon,
  'backups': ArchiveRestoreIcon, 'data-backups': DatabaseBackupIcon,
}
const navItems = computed(() => visibleNav.value.map(n => ({
  id: n.id, label: t(`settings.nav.${n.label}`), icon: ICONS[n.id], group: n.group && t(`settings.groups.${n.group}`),
})))
usePageDetail('settings', () => (listing.value ? undefined : navItems.value.find(n => n.id === active.value)?.label))
</script>

<template>
  <div class="flex flex-col sm:flex-row h-full">

    <SectionNav v-model="active" :items="navItems" listed />

    <header v-if="phone" class="flex h-12 shrink-0 items-center gap-1 border-b border-base-300 px-2">
      <Button v-if="!listing" variant="ghost" size="icon" :aria-label="t('common.back')" @click="backToList"><ChevronLeftIcon class="size-5" /></Button>
      <h2 :class="['min-w-0 truncate text-base font-semibold', listing && 'px-2']">{{ listing ? t('apps.settings') : navItems.find(n => n.id === active)?.label }}</h2>
    </header>
    <SectionList v-if="listing" class="settings-back flex-1 overflow-y-auto" :items="navItems" @select="openFromList" />

    <AppPage v-else :key="phone ? active : ''" :class="phone && 'settings-forward'">
      <!-- Forms keep a line one can read; tables and grids take the page. -->
      <div :class="['permissions', 'login'].includes(active) ? '' : active === 'alerting' ? 'max-w-4xl' : ['users', 'groups', 'places'].includes(active) ? 'max-w-3xl' : 'max-w-2xl'">

        <ProfileSection v-if="active === 'profile'" />
        <AiAccessSection v-else-if="active === 'ai'" />
        <UserListPanel v-else-if="active === 'users'" />
        <PlacesSection v-else-if="active === 'places'" />
        <PermissionsSection v-else-if="active === 'permissions'" />
        <GroupsSection v-else-if="active === 'groups'" />
        <SecureAccessSection v-else-if="active === 'secure'" />
        <NetworkSection v-else-if="active === 'network'" />
        <FirewallSection v-else-if="active === 'firewall'" />
        <LoginPageSection v-else-if="active === 'login'" />
        <TelemetrySection v-else-if="active === 'telemetry'" />
        <UpdateSection v-else-if="active === 'updates'" />
        <AlertingSection v-else-if="active === 'alerting'" />
        <NotificationsSection v-else-if="active === 'notifications'" />
        <BackupSection v-else-if="active === 'backups'" />
        <DataBackupSection v-else-if="active === 'data-backups'" />

      </div>
    </AppPage>

  </div>
</template>

<style scoped>
/* One page to the next, in the direction one goes. */
.settings-forward { animation: settings-in var(--dur-slow) var(--ease-out); --from: 24px; }
.settings-back { animation: settings-in var(--dur-slow) var(--ease-out); --from: -24px; }
@keyframes settings-in { from { opacity: 0; transform: translateX(var(--from)); } }
</style>
