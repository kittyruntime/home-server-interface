<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { BellIcon, LogOutIcon, MenuIcon, SearchIcon } from '@lucide/vue'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import Modal from './ui/Modal.vue'
import SidebarNavIcon from './desktop/SidebarNavIcon.vue'
import BellIndicator from './activity/BellIndicator.vue'
import { useAuth } from '../lib/auth'
import { navLabel, type NavItem } from '../lib/sidebar-nav'

/* A phone's bottom bar: the first four apps, by name, and a menu for
   everything else. The four never change place with the app that is open. */
const props = defineProps<{ items: NavItem[]; active: string; unread: number; dot: (id: string) => string | null }>()
const emit = defineEmits<{ select: [id: string]; search: []; activity: []; profile: []; logout: [] }>()

const { t } = useI18n()
const { currentUsername, isAdmin } = useAuth()
const initials = computed(() => (currentUsername.value ?? 'U').slice(0, 2).toUpperCase())

const primary = computed(() => props.items.slice(0, 4))
const others = computed(() => props.items.slice(4))
const elsewhere = computed(() => !primary.value.some(item => item.id === props.active))
const otherDot = computed(() => others.value.map(item => props.dot(item.id)).find(Boolean) ?? null)
const count = computed(() => props.unread > 9 ? '9+' : String(props.unread))

const open = ref(false)
const menu = ref<InstanceType<typeof Modal> | null>(null)
function then(action: () => void) {
  menu.value?.requestClose()
  action()
}

const TAB = 'relative flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-field text-2xs font-medium outline-none focus-visible:bg-base-200'
const TILE = 'relative flex min-w-0 flex-col items-center justify-center gap-2 rounded-box bg-base-200 px-1 py-4 text-xs outline-none focus-visible:ring-2 focus-visible:ring-primary active:bg-base-300'
const BADGE = 'absolute flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-2xs font-bold leading-none text-primary-content tabular-nums'
</script>

<template>
  <nav class="frost frost-bar frost-edge-top flex w-full shrink-0 items-stretch px-1 pb-[env(safe-area-inset-bottom)] sm:hidden" :aria-label="t('mobileNav.label')">
    <button v-for="item in primary" :key="item.id" type="button" :aria-current="active === item.id ? 'page' : undefined"
      :class="[TAB, 'h-14', active === item.id ? 'text-base-content' : 'text-base-content/70']" @click="emit('select', item.id)">
      <span :class="['relative flex h-7 w-12 items-center justify-center rounded-full transition-colors', active === item.id && 'bg-primary text-primary-content']">
        <SidebarNavIcon :id="item.id" class="size-5" />
        <span v-if="dot(item.id) && active !== item.id" :class="['absolute right-2 top-0.5 size-2 rounded-full', dot(item.id)]" />
      </span>
      <span class="max-w-full truncate px-0.5">{{ navLabel(item) }}</span>
    </button>
    <button type="button" aria-haspopup="dialog" :aria-expanded="open"
      :class="[TAB, 'h-14', elsewhere ? 'text-base-content' : 'text-base-content/70']" @click="open = true">
      <span :class="['relative flex h-7 w-12 items-center justify-center rounded-full transition-colors', elsewhere && 'bg-primary text-primary-content']">
        <MenuIcon class="size-5" aria-hidden="true" />
        <span v-if="unread" :class="[BADGE, 'right-0.5 -top-1 ring-2 ring-base-100']">{{ count }}</span>
        <span v-else-if="otherDot" :class="['absolute right-2 top-0.5 size-2 rounded-full', otherDot]" />
      </span>
      <span class="max-w-full truncate px-0.5">{{ t('mobileNav.menu') }}</span>
    </button>
  </nav>

  <Modal v-if="open" ref="menu" panel-class="w-full" initial-focus="[data-menu-search]" @close="open = false">
    <template #header><h2 class="text-base font-semibold">{{ t('mobileNav.menu') }}</h2></template>
    <div class="space-y-4 p-4">
      <button type="button" data-menu-search class="flex h-11 w-full items-center gap-3 rounded-field border border-base-300 px-3 text-sm text-base-content/70 outline-none focus-visible:ring-2 focus-visible:ring-primary" @click="then(() => emit('search'))">
        <SearchIcon class="size-4 shrink-0" aria-hidden="true" />{{ t('palette.label') }}
      </button>
      <div class="grid grid-cols-3 gap-2">
        <button v-for="item in others" :key="item.id" type="button" :aria-current="active === item.id ? 'page' : undefined"
          :class="[TILE, active === item.id && 'ring-2 ring-primary']" @click="then(() => emit('select', item.id))">
          <SidebarNavIcon :id="item.id" class="size-6" />
          <span class="max-w-full truncate">{{ item.label }}</span>
          <span v-if="dot(item.id)" :class="['absolute right-3 top-3 size-2 rounded-full', dot(item.id)]" />
        </button>
        <button type="button" :aria-current="active === 'activity' ? 'page' : undefined"
          :class="[TILE, active === 'activity' && 'ring-2 ring-primary']" @click="then(() => emit('activity'))">
          <BellIcon class="size-6" aria-hidden="true" />
          <span class="max-w-full truncate">{{ t('ui.views.DashboardLayout.activity') }}</span>
          <span v-if="unread" :class="[BADGE, 'right-2 top-2']">{{ count }}</span>
          <BellIndicator />
        </button>
      </div>
      <div class="flex items-center gap-2 border-t border-base-300 pt-3">
        <button type="button" class="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-field text-left outline-none focus-visible:ring-2 focus-visible:ring-primary" @click="then(() => emit('profile'))">
          <Avatar class="size-9 text-xs"><AvatarFallback class="bg-primary font-bold text-primary-content">{{ initials }}</AvatarFallback></Avatar>
          <span class="min-w-0">
            <span class="block truncate text-sm font-medium">{{ currentUsername }}</span>
            <span class="block text-xs text-base-content/70">{{ isAdmin ? t('account.administrator') : t('account.user') }}</span>
          </span>
        </button>
        <Button variant="ghost" class="h-11 text-error" @click="then(() => emit('logout'))"><LogOutIcon />{{ t('account.signOut') }}</Button>
      </div>
    </div>
  </Modal>
</template>
