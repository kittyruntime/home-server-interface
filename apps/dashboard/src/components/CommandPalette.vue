<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, nextTick, onMounted, ref, watch, type Component } from 'vue'
import {
  ArchiveIcon, CameraIcon, CloudUploadIcon, DatabaseIcon, FileIcon, FolderIcon, HardDriveIcon, KeyRoundIcon,
  LayersIcon, Settings2Icon, Share2Icon, ShieldCheckIcon, UploadIcon, UserPlusIcon,
} from '@lucide/vue'
import Modal from './ui/Modal.vue'
import SidebarNavIcon from './desktop/SidebarNavIcon.vue'
import { trpc } from '../lib/trpc'
import { useAuth } from '../lib/auth'
import { APP_LABEL, type AppId } from '../lib/desktop'
import { SECTIONS, SECTION_LABELS } from '../lib/storage-nav'
import { focusFolder, focusStorageSection, requestApp } from '../lib/app-focus'
import { filterCommands, type Command, type CommandGroup } from '../lib/command-palette'

// Ctrl+K, Cmd+K or /: find an app, a section, a task or a file by name and
// open it. Apps and sections are filtered as you type; files are searched in
// the Places you can read once two letters are typed.
const props = defineProps<{ apps: string[] }>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
const { isAdmin, isUserManager } = useAuth()

const query = ref('')
const input = ref<HTMLInputElement | null>(null)
const active = ref(0)

type FileHit = { path: string; name: string; isDir: boolean; placeName: string; placeId: string }
const files = ref<FileHit[]>([])
const searching = ref(false)

const has = (app: string) => props.apps.includes(app)

// Settings sections, as Settings shows them to this account.
const SETTINGS: Array<{ id: string; label: string; show: () => boolean }> = [
  { id: 'profile', label: 'profile', show: () => true },
  { id: 'ai', label: 'ai', show: () => true },
  { id: 'users', label: 'users', show: () => isUserManager.value },
  { id: 'places', label: 'places', show: () => isAdmin.value },
  { id: 'permissions', label: 'permissions', show: () => isAdmin.value },
  { id: 'groups', label: 'groups', show: () => isAdmin.value },
  { id: 'alerting', label: 'alerting', show: () => isAdmin.value },
  { id: 'notifications', label: 'notifications', show: () => isAdmin.value },
  { id: 'secure', label: 'secure', show: () => isAdmin.value },
  { id: 'network', label: 'network', show: () => isAdmin.value },
  { id: 'login', label: 'login', show: () => isAdmin.value },
  { id: 'updates', label: 'updates', show: () => isAdmin.value },
  { id: 'telemetry', label: 'telemetry', show: () => isAdmin.value },
  { id: 'backups', label: 'backups', show: () => isAdmin.value },
  { id: 'data-backups', label: 'dataBackups', show: () => isAdmin.value },
]

const kw = (key: string) => { const v = t(`palette.keywords.${key}`); return v === `palette.keywords.${key}` ? [] : [v] }

const commands = computed<Command[]>(() => {
  const out: Command[] = []
  for (const app of props.apps) {
    if (!(app in APP_LABEL) || app === 'file-preview' || app === 'activity') continue
    out.push({ id: `app:${app}`, group: 'apps', label: APP_LABEL[app as AppId], keywords: [], target: { app } })
  }
  if (has('settings')) {
    for (const s of SETTINGS) {
      if (!s.show()) continue
      out.push({ id: `settings:${s.id}`, group: 'settings', label: t(`settings.nav.${s.label}`), keywords: [APP_LABEL.settings, ...kw(s.id)], target: { app: 'settings', section: s.id } })
    }
  }
  if (has('storage')) {
    for (const s of SECTIONS) out.push({ id: `storage:${s}`, group: 'storage', label: SECTION_LABELS[s], keywords: [APP_LABEL.storage, ...kw(s)], target: { app: 'storage', section: s } })
  }
  const action = (id: string, app: string, section?: string, show = true) => {
    if (show && has(app)) out.push({ id: `action:${id}`, group: 'actions', label: t(`palette.actions.${id}`), keywords: kw(id), target: { app, section } })
  }
  action('share', 'sharing')
  action('snapshot', 'storage', 'snapshots')
  action('volume', 'storage', 'volumes')
  action('user', 'settings', 'users', isUserManager.value)
  action('update', 'settings', 'updates', isAdmin.value)
  action('backup', 'settings', 'data-backups', isAdmin.value)
  action('twoFactor', 'settings', 'profile')
  return out
})

const GROUP_ORDER: CommandGroup[] = ['apps', 'actions', 'settings', 'storage']
const matched = computed(() => {
  const found = filterCommands(query.value, commands.value)
  // With nothing typed: apps and tasks only, the rest is one word away.
  const shown = query.value.trim() ? found : found.filter(c => c.group === 'apps' || c.group === 'actions')
  return GROUP_ORDER.map(g => ({ group: g, items: shown.filter(c => c.group === g).slice(0, 8) })).filter(g => g.items.length)
})

type Row = { kind: 'command'; command: Command } | { kind: 'file'; file: FileHit }
const rows = computed<Row[]>(() => [
  ...matched.value.flatMap(g => g.items.map(command => ({ kind: 'command' as const, command }))),
  ...files.value.map(file => ({ kind: 'file' as const, file })),
])
const indexOfCommand = (c: Command) => rows.value.findIndex(r => r.kind === 'command' && r.command.id === c.id)
const indexOfFile = (f: FileHit) => rows.value.findIndex(r => r.kind === 'file' && r.file.path === f.path)

watch(query, () => { active.value = 0 })
watch(rows, r => { if (active.value >= r.length) active.value = Math.max(0, r.length - 1) })

// Files: after a pause in typing, the latest answer only.
let timer: ReturnType<typeof setTimeout> | undefined
let seq = 0
watch(query, q => {
  clearTimeout(timer)
  const v = q.trim()
  if (v.length < 2) {
    files.value = []
    searching.value = false
    return
  }
  searching.value = true
  const mine = ++seq
  timer = setTimeout(async () => {
    try {
      const res = await trpc.fs.searchAll.query({ query: v })
      if (mine === seq) files.value = res
    } catch {
      if (mine === seq) files.value = []
    } finally {
      if (mine === seq) searching.value = false
    }
  }, 250)
})

onMounted(() => { void nextTick(() => input.value?.focus()) })

function close() {
  emit('close')
}

function run(row: Row | undefined) {
  if (!row) return
  if (row.kind === 'file') {
    const f = row.file
    focusFolder(f.isDir ? f.path : f.path.slice(0, f.path.lastIndexOf('/')) || '/')
  } else {
    const { app, section } = row.command.target
    if (app === 'storage' && section) focusStorageSection(section)
    else requestApp(app, section)
  }
  close()
}

function onKeydown(e: KeyboardEvent) {
  const n = rows.value.length
  if (e.key === 'ArrowDown' && n) {
    e.preventDefault()
    active.value = (active.value + 1) % n
  } else if (e.key === 'ArrowUp' && n) {
    e.preventDefault()
    active.value = (active.value - 1 + n) % n
  } else if (e.key === 'Enter') {
    e.preventDefault()
    run(rows.value[active.value])
  }
}

watch(active, i => {
  void nextTick(() => document.getElementById(`palette-row-${i}`)?.scrollIntoView({ block: 'nearest' }))
})

const ACTION_ICON: Record<string, Component> = {
  share: Share2Icon, snapshot: CameraIcon, volume: DatabaseIcon, user: UserPlusIcon, update: UploadIcon,
  backup: CloudUploadIcon, twoFactor: ShieldCheckIcon,
}
const STORAGE_ICON: Record<string, Component> = {
  disks: HardDriveIcon, pools: LayersIcon, volumes: DatabaseIcon, snapshots: CameraIcon, maintenance: ArchiveIcon,
}
function iconOf(c: Command): Component | null {
  if (c.group === 'actions') return ACTION_ICON[c.id.slice('action:'.length)] ?? Settings2Icon
  if (c.group === 'storage') return STORAGE_ICON[c.target.section ?? ''] ?? HardDriveIcon
  if (c.group === 'settings') return c.target.section === 'secure' ? KeyRoundIcon : Settings2Icon
  return null
}
function sectionHint(c: Command): string {
  if (c.group === 'settings') return APP_LABEL.settings
  if (c.group === 'storage') return APP_LABEL.storage
  return ''
}
function folderOf(f: FileHit): string {
  const dir = f.path.slice(0, f.path.lastIndexOf('/'))
  return dir || '/'
}
</script>

<template>
  <Modal :label="t('palette.label')" panel-class="w-full max-w-xl self-start mt-[12vh]" :show-close="false" @close="emit('close')">
    <div class="border-b border-base-300 px-4 py-3">
      <input
        ref="input"
        v-model="query"
        type="search"
        role="combobox"
        aria-expanded="true"
        aria-controls="palette-list"
        :aria-activedescendant="rows.length ? `palette-row-${active}` : undefined"
        :aria-label="t('palette.label')"
        :placeholder="t('palette.placeholder')"
        autocomplete="off"
        spellcheck="false"
        class="w-full bg-transparent text-base text-base-content outline-none placeholder:text-base-content/50"
        @keydown="onKeydown"
      >
    </div>
    <div id="palette-list" role="listbox" :aria-label="t('palette.label')" class="max-h-[min(60vh,28rem)] overflow-y-auto overscroll-contain p-2">
      <template v-for="g in matched" :key="g.group">
        <p class="px-2 pb-1 pt-2 text-2xs font-semibold uppercase tracking-caps text-base-content/60">{{ t(`palette.groups.${g.group}`) }}</p>
        <button
          v-for="c in g.items"
          :id="`palette-row-${indexOfCommand(c)}`"
          :key="c.id"
          type="button"
          role="option"
          :aria-selected="active === indexOfCommand(c)"
          :class="['flex min-h-10 w-full items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm', active === indexOfCommand(c) ? 'bg-base-200 text-base-content' : 'text-base-content/90']"
          @mousemove="active = indexOfCommand(c)"
          @click="run({ kind: 'command', command: c })"
        >
          <SidebarNavIcon v-if="c.group === 'apps'" :id="c.target.app" class="size-5 shrink-0" />
          <component :is="iconOf(c)" v-else class="size-4 shrink-0 text-base-content/70" aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate">{{ c.label }}</span>
          <span v-if="sectionHint(c)" class="shrink-0 text-xs text-base-content/60">{{ sectionHint(c) }}</span>
        </button>
      </template>

      <template v-if="files.length">
        <p class="px-2 pb-1 pt-2 text-2xs font-semibold uppercase tracking-caps text-base-content/60">{{ t('palette.groups.files') }}</p>
        <button
          v-for="f in files"
          :id="`palette-row-${indexOfFile(f)}`"
          :key="f.path"
          type="button"
          role="option"
          :aria-selected="active === indexOfFile(f)"
          :class="['flex min-h-10 w-full items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm', active === indexOfFile(f) ? 'bg-base-200 text-base-content' : 'text-base-content/90']"
          @mousemove="active = indexOfFile(f)"
          @click="run({ kind: 'file', file: f })"
        >
          <component :is="f.isDir ? FolderIcon : FileIcon" class="size-4 shrink-0 text-base-content/70" aria-hidden="true" />
          <span class="min-w-0 flex-1">
            <span class="block truncate">{{ f.name }}</span>
            <span class="block truncate text-xs text-base-content/60">{{ folderOf(f) }}</span>
          </span>
          <span class="hidden shrink-0 text-xs text-base-content/60 sm:inline">{{ t('palette.in', { place: f.placeName }) }}</span>
        </button>
      </template>

      <p v-if="searching" class="px-2 py-2 text-xs text-base-content/60" aria-live="polite">{{ t('palette.searching') }}</p>
      <p v-else-if="!rows.length" class="px-2 py-6 text-center text-sm text-base-content/60" aria-live="polite">{{ t('palette.noResults') }}</p>
    </div>
    <p class="hidden items-center gap-3 border-t border-base-300 px-4 py-2 text-2xs text-base-content/60 sm:flex">
      <span><kbd class="kbd kbd-xs">↑</kbd> <kbd class="kbd kbd-xs">↓</kbd> {{ t('palette.navigate') }}</span>
      <span><kbd class="kbd kbd-xs">↵</kbd> {{ t('palette.open') }}</span>
      <span class="ml-auto">{{ t('palette.hint') }}</span>
    </p>
  </Modal>
</template>
