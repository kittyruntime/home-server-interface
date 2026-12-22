<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import SectionNav from '@/components/ui/SectionNav.vue'
import { ArchiveRestoreIcon, BellIcon, BotIcon, BrickWallIcon, CircleUserRoundIcon, DatabaseBackupIcon, FolderKeyIcon, KeyRoundIcon, NetworkIcon, RefreshCwIcon, SatelliteDishIcon, ShieldLockIcon, TriangleAlertIcon, UserRoundGroupIcon, UsersIcon } from '@lucide/vue'
import { ref, computed, watch } from 'vue'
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

const { t } = useI18n()

const { isAdmin, isUserManager } = useAuth()

type SectionId = 'profile' | 'ai' | 'users' | 'places' | 'permissions' | 'groups' | 'updates' | 'alerting' | 'notifications' | 'secure' | 'network' | 'firewall' | 'telemetry' | 'backups' | 'data-backups'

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
  { id: 'updates',     label: 'updates',     show: () => isAdmin.value, group: 'system' },
  { id: 'telemetry',   label: 'telemetry',   show: () => isAdmin.value, group: 'system' },
  { id: 'backups',     label: 'backups', show: () => isAdmin.value, group: 'backup' },
  { id: 'data-backups', label: 'dataBackups', show: () => isAdmin.value, group: 'backup' },
]

const visibleNav = computed(() => nav.filter(n => n.show()))

const active = ref<SectionId>(props.focusSection ?? 'profile')

watch(() => props.focusSection, s => { if (s) active.value = s })

// A link from one access screen to a page of another.
watch(accessTarget, target => { if (target) active.value = target.section })

function focusOn(section: SectionId) {
  active.value = section
}

defineExpose({ focusOn })

const ICONS: Record<SectionId, Component> = {
  'profile': CircleUserRoundIcon, 'ai': BotIcon, 'users': UsersIcon, 'places': FolderKeyIcon,
  'permissions': KeyRoundIcon, 'groups': UserRoundGroupIcon, 'alerting': TriangleAlertIcon,
  'notifications': BellIcon, 'secure': ShieldLockIcon, 'network': NetworkIcon, 'firewall': BrickWallIcon, 'updates': RefreshCwIcon, 'telemetry': SatelliteDishIcon,
  'backups': ArchiveRestoreIcon, 'data-backups': DatabaseBackupIcon,
}
const navItems = computed(() => visibleNav.value.map(n => ({
  id: n.id, label: t(`settings.nav.${n.label}`), icon: ICONS[n.id], group: n.group && t(`settings.groups.${n.group}`),
})))
</script>

<template>
  <div class="flex flex-col sm:flex-row h-full">

    <SectionNav v-model="active" :items="navItems" />

    <!-- ── Content area ───────────────────────────────────────────────── -->
    <div class="flex-1 overflow-y-auto">
      <div :class="['p-4 sm:p-8', active === 'permissions' ? 'max-w-6xl' : ['users', 'groups', 'places'].includes(active) ? 'max-w-3xl' : 'max-w-2xl']">

        <ProfileSection v-if="active === 'profile'" />
        <AiAccessSection v-else-if="active === 'ai'" />
        <UserListPanel v-else-if="active === 'users'" />
        <PlacesSection v-else-if="active === 'places'" />
        <PermissionsSection v-else-if="active === 'permissions'" />
        <GroupsSection v-else-if="active === 'groups'" />
        <SecureAccessSection v-else-if="active === 'secure'" />
        <NetworkSection v-else-if="active === 'network'" />
        <FirewallSection v-else-if="active === 'firewall'" />
        <TelemetrySection v-else-if="active === 'telemetry'" />
        <UpdateSection v-else-if="active === 'updates'" />
        <AlertingSection v-else-if="active === 'alerting'" />
        <NotificationsSection v-else-if="active === 'notifications'" />
        <BackupSection v-else-if="active === 'backups'" />
        <DataBackupSection v-else-if="active === 'data-backups'" />

      </div>
    </div>

  </div>
</template>
