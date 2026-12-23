<script setup lang="ts">
import { pageDetail, usePageTitle } from '../lib/page-title'
import { useI18n } from 'vue-i18n'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { ref, computed, defineAsyncComponent, watch, onMounted, onUnmounted, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useAuth } from '../lib/auth'
import { useAlerts } from '../composables/useAlerts'
import { APP_LABEL, useDesktop, type AppId, type SettingsSection } from '../lib/desktop'
import { pendingApp, pendingAppFocus, pendingFolder, pendingPlaceAccess, pendingSettings } from '../lib/app-focus'
import { useSystemNotifications } from '../lib/systemNotifications'
import { useNotifications } from '../lib/notifications'
import { trpc } from '../lib/trpc'
import { disablePush } from '../lib/push'
import DashboardPanel from '../components/dashboard/DashboardPanel.vue'
import SidebarNavIcon from '../components/desktop/SidebarNavIcon.vue'
import { navLabel, useSidebarNav, orderedIds, reorder, persistOrder, setOrder, resetOrder } from '../lib/sidebar-nav'
import { syncPreferences } from '../lib/preferences'
import { appFromQuery, appQuery, allowedAppIds } from '../lib/app-route'
import { showAppsView } from '../lib/apps-view'
// Dashboard + Files stay eager (default view / most-used); the rest split into
// their own chunks and load when their app is first opened.
import type AppsPanelT from '../components/apps/AppsPanel.vue'
import { newVmRequest, vmSupportMissing, vmSupportOpen, vmsAvailable } from '../lib/vms'
import AppsTabs from '../components/apps/AppsTabs.vue'
import { ActivityPanel, AppsPanel, AssistantPanel, FileBrowserPanel, MonitorPanel, VmsPanel, SettingsPanel, SharingPanel, StoragePanel, prefetchPanel, prefetchPanels } from '../lib/panels'
import MobileNav from '../components/MobileNav.vue'
import { coarsePointer, roomForWindows } from '../lib/device'
import AccountMenu from '../components/AccountMenu.vue'
import ActivityPopover from '../components/ActivityPopover.vue'
import BellIndicator from '../components/activity/BellIndicator.vue'
import AgentRequests from '../components/AgentRequests.vue'
import { navCapability, refreshAssistantStatus } from '../lib/assistant'
import { raiseToasts } from '../lib/toast-layer'
import ConfirmDialog from '../components/ui/ConfirmDialog.vue'
import ConflictDialog from '../components/ui/ConflictDialog.vue'
import { conflictQuestion } from '../lib/conflicts'
import PlanDialog from '../components/ui/PlanDialog.vue'
import JobLogsDialog from '../components/JobLogsDialog.vue'
import { Toaster } from '@/components/ui/sonner'
import { maintenance } from '../lib/maintenance'
import { takeWhatsNew, type WhatsNew } from '../lib/whats-new'
import Dock from '../components/desktop/Dock.vue'
import Launchpad from '../components/desktop/Launchpad.vue'
import CommandPalette from '../components/CommandPalette.vue'
import { isTypingTarget, paletteShortcut } from '../lib/command-palette'
import { useWallpaper } from '../lib/wallpaper'
import DesktopShell from '../components/desktop/DesktopShell.vue'
import { BellIcon, LayoutGridIcon, PlusIcon, SearchIcon, ShieldAlertIcon, ShieldCheckIcon, TriangleAlertIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

const { t } = useI18n()

const router = useRouter()
const route = useRoute()
const { isAdmin, mustChangePassword, logout } = useAuth()
const { appHasAlerts } = useAlerts()
const { desktopMode, openApp, windows } = useDesktop()
const { unread } = useSystemNotifications()
const { notifications: operations } = useNotifications()

const isMobile = ref(window.innerWidth < 640)
const hasRoom = () => roomForWindows(window.innerWidth, window.screen.width, window.screen.height, coarsePointer)
const roomy = ref(hasRoom())
const launchpadOpen = ref(false)

function updateIsMobile() {
  isMobile.value = window.innerWidth < 640
  roomy.value = hasRoom()
}

const updateAvailable = ref(false)

async function checkUpdateBadge() {
  if (!isAdmin.value) return
  try {
    const s = await trpc.update.status.query()
    updateAvailable.value = s.hasUpdate
  } catch { /* non-critical */ }
}

// After an update, what changed: once per administrator (lib/whats-new.ts).
const WhatsNewDialog = defineAsyncComponent(() => import('../components/WhatsNewDialog.vue'))
const whatsNew = ref<WhatsNew | null>(null)
async function checkWhatsNew() {
  if (isAdmin.value && !mustChangePassword.value) whatsNew.value = await takeWhatsNew()
}

// Desktop mode on a wide screen: windows over the wallpaper. In both layouts
// the wallpaper (or the ambient field) spans the screen and the bars are
// frosted over it; the classic layout veils it behind the content.
const onDesktop = computed(() => desktopMode.value && roomy.value)
const { backgroundStyle: wallpaperStyle, current: wallpaper } = useWallpaper()
const hasWallpaper = computed(() => wallpaper.value.kind !== 'none')

const activeApp        = ref<string>('dashboard')
const settingsSection  = ref<'profile' | 'users' | 'places' | 'permissions' | 'groups' | 'notifications' | 'data-backups' | 'secure' | 'updates' | 'alerting' | null>(null)
const appsPanelRef     = ref<InstanceType<typeof AppsPanelT> | null>(null)

// Unread system notifications plus operations that are running or failed.
const badgeCount = computed(() => unread.value + operations.value.filter(n => n.type === 'progress' || n.type === 'error').length)

// A freshly installed app is shown in Apps (#36).
watch(pendingAppFocus, name => {
  if (!name) return
  if (onDesktop.value) openApp('apps')
  else activeApp.value = 'apps'
})

// The Activity panel asks for the notification settings.
// A notification opens its folder: the file manager takes the request.
watch(pendingFolder, path => {
  if (!path) return
  if (onDesktop.value) openApp('files')
  else activeApp.value = 'files'
})

watch(pendingSettings, section => {
  if (!section) return
  pendingSettings.value = null
  if (onDesktop.value) openApp('settings', section)
  else openSettings(section)
})

// A dashboard widget asks for the app it is about.
watch(pendingApp, req => {
  if (!req) return
  pendingApp.value = null
  if (!allowedApps().includes(req.app)) return
  const desktop = onDesktop.value
  if (req.app === 'settings') {
    if (desktop) openApp('settings', req.section as SettingsSection | undefined)
    else openSettings((req.section ?? null) as typeof settingsSection.value)
  } else if (desktop) openApp(req.app as AppId)
  else activeApp.value = req.app
})

// A place's properties ask for its access settings (#194).
watch(pendingPlaceAccess, id => {
  if (!id) return
  if (onDesktop.value) openApp('settings', 'places')
  else openSettings('places')
})

const activeAppLabel = computed(() => {
  if (activeApp.value === 'dashboard') return t('uis.views.DashboardLayout.overview')
  if (activeApp.value === 'files') return t('uis.views.DashboardLayout.files')
  if (activeApp.value === 'settings') return t('uis.views.DashboardLayout.settings')
  if (activeApp.value === 'apps') return t('uis.views.DashboardLayout.apps')
  if (activeApp.value === 'storage') return t('uis.views.DashboardLayout.storage')
  if (activeApp.value === 'monitor') return t('uis.views.DashboardLayout.monitor')
  if (activeApp.value === 'vms') return t('apps.vms')
  if (activeApp.value === 'sharing') return t('uis.views.DashboardLayout.sharing')
  if (activeApp.value === 'assistant') return t('apps.assistant')
  if (activeApp.value === 'activity') return t('apps.activity')
  return t('uis.views.DashboardLayout.overview')
})

// The tab says which app is open; over the desktop, the window in front.
usePageTitle(() => {
  if (!onDesktop.value) return [activeAppLabel.value, pageDetail(activeApp.value)]
  const front = [...windows.value].filter(w => !w.minimized).sort((a, b) => b.zIndex - a.zIndex)[0]
  if (!front) return [t('uis.views.DashboardLayout.overview')]
  return front.appId === 'file-preview' ? [front.filePreview?.name] : [APP_LABEL[front.appId], pageDetail(front.appId)]
})

// Settings on one of its sections. On a phone the section is a page of its own,
// in the URL (SettingsPanel.vue).
function openSettings(section: typeof settingsSection.value) {
  if (isMobile.value && section) {
    void router.push({ query: { ...route.query, app: 'settings', section } })
    return
  }
  activeApp.value = 'settings'
  // Through null, so asking twice for the same section opens it twice.
  settingsSection.value = null
  void nextTick(() => { settingsSection.value = section })
}

function selectApp(id: string) {
  activeApp.value = id
}

// Data-driven, user-orderable sidebar / mobile nav (order persisted per-browser).
const { items: navItems } = useSidebarNav(() => isAdmin.value, navCapability)

// The open app is in the URL (?app=storage, #90): a reload or a link opens it
// again, and the browser's back button returns to the previous app.
const allowedApps = () => allowedAppIds(navItems.value.map(item => item.id))
// A link to the former App Store app opens the store view of Apps.
const fromLegacyStore = (app: unknown) => { if (app === 'store') showAppsView('store') }
fromLegacyStore(route.query.app)
activeApp.value = appFromQuery(route.query.app, allowedApps())
watch(activeApp, id => {
  if ((route.query.app ?? 'dashboard') !== id) void router.push({ query: appQuery(route.query, id) as Record<string, string> })
})
watch(() => route.query.app, app => {
  fromLegacyStore(app)
  const id = appFromQuery(app, allowedApps())
  if (id !== activeApp.value) activeApp.value = id
})

// What an app's icon says while another one is open.
function navDot(id: string): string | null {
  if (id === 'settings' && updateAvailable.value) return 'bg-warning'
  return appHasAlerts(id) ? 'bg-error' : null
}

// Native drag-and-drop reorder (desktop sidebar only). Operates on the full
// ordered id list so hidden admin items keep their relative position.
const draggingId = ref<string | null>(null)
function onNavDragStart(id: string, e: DragEvent) {
  draggingId.value = id
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', id)
  }
}
function onNavDragOver(overId: string, e: DragEvent) {
  const dragId = draggingId.value
  if (!dragId || dragId === overId) return
  const full = [...orderedIds.value]
  const from = full.indexOf(dragId)
  if (from === -1 || full.indexOf(overId) === -1) return
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
  const after = e.clientY > rect.top + rect.height / 2
  full.splice(from, 1)
  const to = full.indexOf(overId)
  full.splice(after ? to + 1 : to, 0, dragId)
  reorder(full)
}
function onNavDragEnd() {
  if (draggingId.value) persistOrder()
  draggingId.value = null
}
// Keyboard reorder (drag isn't keyboard-accessible): Alt+ArrowUp/Down moves the
// focused item past its previous/next visible sibling. Operates on the full order
// so hidden admin items keep their positions.
function moveNavItem(id: string, dir: -1 | 1) {
  const visible = navItems.value.map(i => i.id)
  const vi = visible.indexOf(id)
  const target = vi + dir
  if (vi === -1 || target < 0 || target >= visible.length) return
  const targetId = visible[target]
  if (targetId === undefined) return
  const full = [...orderedIds.value]
  full.splice(full.indexOf(id), 1)
  const to = full.indexOf(targetId)
  full.splice(dir > 0 ? to + 1 : to, 0, id)
  setOrder(full)
  nextTick(() => document.querySelector<HTMLElement>(`[data-nav-id="${id}"]`)?.focus())
}
function onNavKeydown(id: string, e: KeyboardEvent) {
  if (!e.altKey) return
  if (e.key === 'ArrowUp')   { e.preventDefault(); moveNavItem(id, -1) }
  if (e.key === 'ArrowDown') { e.preventDefault(); moveNavItem(id,  1) }
}
function resetSidebarOrder() {
  resetOrder()
}

function isActive(id: string) {
  return activeApp.value === id
}

function onDashboardNavigate(target: 'places' | 'store' | 'backups' | 'secure') {
  if (target === 'store') {
    showAppsView('store')
    activeApp.value = 'apps'
    return
  }
  openSettings(target === 'places' ? 'places' : target === 'secure' ? 'secure' : 'data-backups')
}

// The Activity app: a window on the desktop, the whole screen elsewhere.
function openActivity() {
  if (onDesktop.value) openApp('activity')
  else activeApp.value = 'activity'
}

function goToProfile() {
  if (onDesktop.value) openApp('settings', 'profile')
  else openSettings('profile')
}

async function handleLogout() {
  // This device stops getting this account's notifications.
  await disablePush().catch(() => {})
  // Revoke the token server side; a failure must not keep the user signed in.
  await trpc.auth.logout.mutate().catch(() => {})
  logout()
  // Full navigation, not a router push: discards every in-memory store
  // (notifications, alerts, uploads) and poller tied to this session.
  window.location.assign('/login')
}

let updateTimer: ReturnType<typeof setInterval>

// The command palette: Ctrl+K or Cmd+K anywhere (again to close), / when not
// typing; not over another dialog.
const paletteOpen = ref(false)
function onPaletteKey(e: KeyboardEvent) {
  if (maintenance.kind || !paletteShortcut(e, isTypingTarget(e.target))) return
  if (paletteOpen.value) {
    if (e.key !== '/') { e.preventDefault(); paletteOpen.value = false }
    return
  }
  if (document.querySelector('dialog[open], [data-viewer]')) return
  e.preventDefault()
  paletteOpen.value = true
}

onMounted(() => {
  raiseToasts()
  window.addEventListener('resize', updateIsMobile)
  window.addEventListener('keydown', onPaletteKey, true)
  checkUpdateBadge()
  void checkWhatsNew()
  syncPreferences()
  void refreshAssistantStatus()
  updateTimer = setInterval(checkUpdateBadge, 3_600_000) // hourly
  // Warm the chunks of the apps this user can open, so the first click on one
  // renders at once instead of waiting on its download.
  prefetchPanels(navItems.value.map(item => item.id))
})
onUnmounted(() => {
  window.removeEventListener('resize', updateIsMobile)
  window.removeEventListener('keydown', onPaletteKey, true)
  clearInterval(updateTimer)
})
</script>

<template>
  <!-- Single root wrapper: required so the route <Transition> in App.vue can
       animate this view and its style fallthrough (--ui-dur) merges here. -->
  <div>
    <!-- The wallpaper spans the whole screen in both layouts: the bars are
         frosted over it; desktop windows float on it, the classic layout's
         content sits on a veil of it. -->
    <div
      :class="['flex h-[100dvh] w-full max-w-full flex-col overflow-hidden pt-[env(safe-area-inset-top)] sm:flex-row sm:pb-[env(safe-area-inset-bottom)]', hasWallpaper ? 'bg-base-100' : 'frost-field']"
      :style="wallpaperStyle"
    >

      <!-- Sidebar: 64px (desktop only) -->
      <aside :class="['rail frost frost-bar hidden sm:flex flex-col items-center w-16 text-base-content py-4 flex-shrink-0', !onDesktop && 'rail-named']">

        <template v-if="onDesktop">
          <Dock class="flex-1" @open-launchpad="launchpadOpen = true" />
        </template>
        <template v-else>
          <!-- App nav (drag an icon to reorder, persisted per browser) -->
          <!-- Scrolls on a short screen (a phone held sideways) rather than
             pushing the bell and the account off the bottom. -->
          <nav class="rail-scroll flex min-h-0 w-full flex-1 flex-col items-stretch gap-1 overflow-y-auto overscroll-contain">
            <div
              v-for="item in navItems"
              :key="item.id"
              :draggable="!coarsePointer"
              @dragstart="onNavDragStart(item.id, $event)"
              @pointerenter="prefetchPanel(item.id)"
              @dragover.prevent="onNavDragOver(item.id, $event)"
              @dragend="onNavDragEnd"
              @drop.prevent="onNavDragEnd"
              :class="['relative flex justify-center py-0.5 transition-opacity', draggingId === item.id ? 'opacity-40' : '']"
            >
              <span
                v-if="isActive(item.id)"
                class="absolute left-0 top-1/2 -translate-y-1/2 w-0.5 h-6 bg-primary rounded-r-full"
              />
              <Tooltip>
                <TooltipTrigger as-child>
                  <Button
                    variant="ghost"
                    size="icon-lg"
                    @click="selectApp(item.id)"
                    @keydown="onNavKeydown(item.id, $event)"
                    :data-nav-id="item.id"
                    :aria-label="item.label"
                    :aria-current="isActive(item.id) ? 'page' : undefined"
                    aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                    :class="[
                      'relative rounded-xl [&_svg:not([class*=size-])]:size-5',
                      isActive(item.id)
                        ? 'bg-primary text-primary-content hover:bg-primary hover:text-primary-content'
                        : 'text-base-content/70 hover:text-base-content',
                    ]"
                  >
                    <SidebarNavIcon :id="item.id" />
                    <span class="rail-label">{{ navLabel(item) }}</span>
                    <span v-if="navDot(item.id) && !isActive(item.id)" :class="['absolute top-1.5 right-1.5 size-2 rounded-full', navDot(item.id)]" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">{{ item.label }}</TooltipContent>
              </Tooltip>
            </div>
          </nav>
        </template>

        <!-- Search: the command palette -->
        <Tooltip v-if="!isMobile">
          <TooltipTrigger as-child>
            <Button
              variant="ghost"
              size="icon-lg"
              :aria-label="t('palette.button')"
              aria-keyshortcuts="Control+K Meta+K /"
              class="mb-1 rounded-xl text-base-content/70 hover:text-base-content [&_svg:not([class*=size-])]:size-5"
              @click="paletteOpen = true"
            >
              <SearchIcon />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">{{ t('palette.button') }}</TooltipContent>
        </Tooltip>

        <!-- Notifications bell -->
        <ActivityPopover v-if="!isMobile" side="right" :tooltip="t('ui.views.DashboardLayout.activity')" @open-page="openActivity">
          <Button
            variant="ghost"
            size="icon-lg"
            :aria-label="t('ui.views.DashboardLayout.activity')"
            class="relative mb-2 rounded-xl text-base-content/70 hover:text-base-content data-[state=open]:bg-base-200 data-[state=open]:text-primary [&_svg:not([class*=size-])]:size-5"
          >
            <BellIcon />
            <BellIndicator />
            <span
              v-if="badgeCount > 0"
              class="absolute top-1.5 right-1.5 min-w-[14px] h-3.5 px-0.5 bg-primary rounded-full text-2xs font-bold text-primary-content flex items-center justify-center tabular-nums leading-none"
            >{{ badgeCount > 9 ? '9+' : badgeCount }}</span>
          </Button>
        </ActivityPopover>

        <!-- User avatar -->
        <AccountMenu v-if="!isMobile" @profile="goToProfile" @reset-order="resetSidebarOrder" @logout="handleLogout">
          <template #default="{ initials }">
            <Button
              variant="ghost"
              size="icon"
              :aria-label="t('ui.views.DashboardLayout.account')"
              class="group size-9 rounded-full p-0 select-none hover:bg-transparent"
            >
              <Avatar class="size-9 overflow-visible text-xs opacity-80 transition-[opacity,box-shadow] duration-150 group-hover:opacity-100 group-data-[state=open]:opacity-100 group-data-[state=open]:ring-2 group-data-[state=open]:ring-primary group-data-[state=open]:ring-offset-2 group-data-[state=open]:ring-offset-base-100">
                <AvatarFallback class="bg-primary font-bold text-primary-content">{{ initials }}</AvatarFallback>
              </Avatar>
            </Button>
          </template>
        </AccountMenu>
      </aside>

      <!-- Main area -->
      <main :class="['flex min-w-0 flex-1 flex-col overflow-hidden', !onDesktop && 'frost-context', !onDesktop && hasWallpaper && 'frost-veil', !onDesktop && wallpaper.kind === 'image' && 'frost-veil-image']">
        <!-- Forced password change: this account was created with its password still
           at the value it was seeded with. Not dismissible: the server refuses
           every other mutation until it's changed (see blockIfMustChangePassword
           in trpc/index.ts), so leaving this open to close would just be confusing. -->
        <div
          v-if="mustChangePassword"
          class="flex items-center gap-3 px-4 sm:px-6 py-2 bg-warning/15 border-b text-sm flex-shrink-0"
        >
          <TriangleAlertIcon class="size-4 shrink-0 text-warning" />
          <span class="text-base-content flex-1 min-w-0">
            {{ t('ui.views.DashboardLayout.youMustChangeYourPassword') }}
            <Button variant="link" class="h-auto p-0 font-medium text-base-content underline" @click="goToProfile">{{ t('ui.views.DashboardLayout.changeItNow') }}</Button>
          </span>
        </div>
        <DesktopShell v-if="onDesktop" />
        <template v-else>
          <!-- Top bar, for the apps without a bar of their own: Files (its
             toolbar), the dashboard (its boards) and Settings on a phone (its way
             back) carry their own header. -->
          <header v-if="activeApp !== 'files' && activeApp !== 'dashboard' && !(activeApp === 'settings' && isMobile)" class="h-11 flex items-center justify-between px-4 sm:px-6 border-b border-base-content/10 flex-shrink-0">
            <AppsTabs v-if="activeApp === 'apps' && isAdmin" />
            <span v-else class="eyebrow">{{ activeAppLabel }}</span>
            <Button
              v-if="activeApp === 'apps' && isAdmin"
              size="xs"
              @click="appsPanelRef?.openNew()"
            >
              <PlusIcon />
              {{ t('ui.views.DashboardLayout.newApp') }}
            </Button>
            <div v-if="activeApp === 'vms' && isAdmin && vmsAvailable" class="flex items-center gap-1.5">
              <Button variant="ghost" size="xs" class="relative" :aria-label="t('vmSupport.title')" @click="vmSupportOpen = true">
                <ShieldAlertIcon v-if="vmSupportMissing" class="text-warning" />
                <ShieldCheckIcon v-else />
                <span class="hidden sm:inline">{{ t('vmSupport.button') }}</span>
                <span v-if="vmSupportMissing" class="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-warning" aria-hidden="true" />
              </Button>
              <Button size="xs" @click="newVmRequest++">
                <PlusIcon />
                {{ t('vms.newVm') }}
              </Button>
            </div>
          </header>

          <!-- Content: the keyed wrapper (not the panels: FileBrowserPanel is
             multi-root) cross-fades on app switch, like routes do. -->
          <div :class="['min-w-0 flex-1', activeApp !== 'dashboard' ? 'overflow-hidden' : 'overflow-auto']">
            <Transition name="app-switch" mode="out-in">
              <div :key="activeApp" class="mobile-density h-full">
                <DashboardPanel v-if="activeApp === 'dashboard'" class="h-full" @navigate="onDashboardNavigate" />
                <FileBrowserPanel v-else-if="activeApp === 'files'" class="h-full" />
                <AppsPanel v-else-if="activeApp === 'apps'" ref="appsPanelRef" class="h-full" />
                <SettingsPanel v-else-if="activeApp === 'settings'" class="h-full" :focusSection="settingsSection" />
                <StoragePanel v-else-if="activeApp === 'storage'" class="h-full" />
                <MonitorPanel v-else-if="activeApp === 'monitor'" class="h-full" />
                <VmsPanel v-else-if="activeApp === 'vms'" class="h-full" />
                <SharingPanel v-else-if="activeApp === 'sharing'" class="h-full" />
                <AssistantPanel v-else-if="activeApp === 'assistant'" class="h-full" />
                <ActivityPanel v-else-if="activeApp === 'activity'" class="h-full" />
                <div v-else class="flex items-center justify-center h-full text-base-content/70 select-none">
                  <div class="text-center space-y-3">
                    <LayoutGridIcon class="size-12 mx-auto opacity-20" :stroke-width="1" />
                    <p class="text-sm">{{ t('ui.views.DashboardLayout.selectAnAppFromThe') }}</p>
                  </div>
                </div>
              </div>
            </Transition>
          </div>
        </template>
      </main>

      <MobileNav v-if="isMobile" :items="navItems" :active="activeApp" :unread="badgeCount" :dot="navDot"
        @select="selectApp" @search="paletteOpen = true" @activity="openActivity" @profile="goToProfile" @logout="handleLogout" />

    </div>

    <!-- Nothing to report while the server is away (#132). -->
    <!-- A popover is promoted to the top layer, so toasts stay visible above an
       open native dialog (raiseToasts re-shows it whenever one opens). -->
    <div popover="manual" data-toast-layer class="toast-layer">
      <Toaster v-if="!maintenance.kind" position="top-right" close-button />
    </div>
    <ConfirmDialog />
    <ConflictDialog v-if="conflictQuestion" :key="conflictQuestion.id" />
    <AgentRequests v-if="!maintenance.kind" />
    <PlanDialog />
    <JobLogsDialog v-if="isAdmin" />
    <Launchpad v-if="launchpadOpen" @close="launchpadOpen = false" />
    <WhatsNewDialog v-if="whatsNew && !maintenance.kind" :news="whatsNew" @close="whatsNew = null" />
    <CommandPalette v-if="paletteOpen" :apps="allowedApps()" @close="paletteOpen = false" />
  </div>
</template>
