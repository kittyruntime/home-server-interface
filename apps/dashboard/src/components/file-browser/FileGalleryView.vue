<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import LoadingSpinner from '../ui/LoadingSpinner.vue'
import FileThumb from './FileThumb.vue'
import FileTypeIcon from './FileTypeIcon.vue'
import { dateFormat } from '../../lib/intl-cache'
import { categoryOf } from '../../lib/file-category'
import { endFileDrag, useFolderDrop, type DropAction } from '../../lib/file-drag'
import { GAP, layoutGallery, rowsBetween, stepGallery, type GalleryRow } from '../../lib/gallery-rows'
import type { Transfer } from '../../lib/uploads'

// Photos and films by month, as large as one likes; folders above, the other
// files below. The same actions as in the list and the grid.

type Entry = { name: string; path: string; type: 'dir' | 'file'; size: number | null; mtime: string }
const props = defineProps<{
  entries: Entry[]
  tileSize: 's' | 'm' | 'l'
  selected: Set<string>
  renamingPath: string | null
  renameValue: string
  pendingPaths?: string[]
  creatingFolder?: boolean
  creatingFile?: boolean
  uploadTasks?: Transfer[]
}>()
const emit = defineEmits<{
  'dragStart': [entry: Entry, event: DragEvent]
  'dropInto': [dir: string, paths: string[], action: DropAction]
  'cardClick': [entry: Entry, event: MouseEvent]
  'cardDblClick': [entry: Entry]
  'selectEntry': [entry: Entry, event: MouseEvent]
  'selectMany': [paths: string[], on: boolean]
  'contextmenu': [entry: Entry, event: MouseEvent]
  'commitRename': []
  'cancelRename': []
  'update:renameValue': [value: string]
}>()
const { t, locale } = useI18n()

const TILE = { s: 120, m: 180, l: 280 }
const root = ref<HTMLElement | null>(null)
const width = ref(0)
const view = ref({ from: 0, to: 1200 })
const isMedia = (e: Entry) => { const c = categoryOf(e.name); return c === 'image' || c === 'video' }
// A phone fits three across at the middle size.
const target = computed(() => width.value < 520 ? TILE[props.tileSize] * 0.64 : TILE[props.tileSize])
const layout = computed(() => layoutGallery(props.entries, width.value, target.value, isMedia))
const shown = computed(() => rowsBetween(layout.value.rows, view.value.from, view.value.to))

let scroller: HTMLElement | null = null
let observer: ResizeObserver | null = null
function measure() {
  if (!root.value || !scroller) return
  width.value = root.value.clientWidth
  const from = scroller.getBoundingClientRect().top - root.value.getBoundingClientRect().top
  view.value = { from, to: from + scroller.clientHeight }
}
onMounted(() => {
  scroller = root.value?.closest<HTMLElement>('[data-file-scroller]') ?? null
  scroller?.addEventListener('scroll', measure, { passive: true })
  observer = new ResizeObserver(measure)
  if (scroller) observer.observe(scroller)
  if (root.value) observer.observe(root.value)
  measure()
})
onBeforeUnmount(() => {
  scroller?.removeEventListener('scroll', measure)
  observer?.disconnect()
})

function revealPath(path: string) {
  const row = layout.value.rows.find(r => r.items.some(i => i.path === path))
  if (!row || !root.value || !scroller) return
  measure()
  const { from, to } = view.value
  if (row.top < from) scroller.scrollTop -= from - row.top + GAP
  else if (row.top + row.height > to) scroller.scrollTop += row.top + row.height - to + GAP
}
const step = (path: string | null, key: string) => stepGallery(layout.value.rows, path, key)
defineExpose({ revealPath, step })

const monthName = computed(() => dateFormat(locale.value, { month: 'long', year: 'numeric' }))
function title(row: GalleryRow<Entry>): string {
  if (row.month === undefined) return t('media.otherFiles')
  if (!row.month) return t('media.noDate')
  const [y, m] = row.month.split('-').map(Number)
  const name = monthName.value.format(new Date(y!, m! - 1, 1))
  return name.charAt(0).toLocaleUpperCase(locale.value) + name.slice(1)
}
/** Everything under a title, to select it at once. */
function under(row: GalleryRow<Entry>): string[] {
  const rows = layout.value.rows
  const at = rows.indexOf(row)
  const end = rows.findIndex((r, i) => i > at && r.kind === 'title')
  return rows.slice(at + 1, end < 0 ? undefined : end).flatMap(r => r.items.map(i => i.path))
}
const allUnder = (row: GalleryRow<Entry>) => under(row).every(p => props.selected.has(p))

const folderDrop = useFolderDrop((dir, paths, action) => emit('dropInto', dir, paths, action))
const pending = (e: Entry) => !!props.pendingPaths?.includes(e.path)
const events = (e: Entry) => pending(e) ? { click: (ev: Event) => ev.stopPropagation() } : {
  click: (ev: MouseEvent) => { ev.stopPropagation(); emit('cardClick', e, ev) },
  dblclick: (ev: MouseEvent) => { ev.stopPropagation(); emit('cardDblClick', e) },
  contextmenu: (ev: MouseEvent) => emit('contextmenu', e, ev),
  dragstart: (ev: DragEvent) => emit('dragStart', e, ev),
  dragend: () => endFileDrag(),
  dragover: (ev: DragEvent) => { if (e.type === 'dir') folderDrop.onDragOver(e.path, ev) },
  dragleave: () => folderDrop.onDragLeave(e.path),
  drop: (ev: DragEvent) => { if (e.type === 'dir') folderDrop.onDrop(e.path, ev) },
}
const underWay = computed(() => (props.uploadTasks?.length ?? 0) + (props.creatingFolder ? 1 : 0) + (props.creatingFile ? 1 : 0))
</script>

<template>
  <div class="px-3 pt-3 pb-6">
    <p v-if="underWay" class="mb-3 flex items-center gap-2 text-xs text-base-content/70"><LoadingSpinner />{{ t('media.adding', underWay) }}</p>
    <div ref="root" class="relative" :style="{ height: `${layout.height}px` }">
      <template v-if="width">
        <div v-for="row in shown" :key="row.key" class="absolute inset-x-0" :style="{ top: `${row.top}px`, height: `${row.height}px` }">
          <!-- A month, or the other files -->
          <div v-if="row.kind === 'title'" class="group/title flex h-full items-end gap-2 pb-2">
            <h3 class="text-sm font-semibold text-base-content">{{ title(row) }}</h3>
            <button type="button" class="rounded px-1 text-xs text-base-content/70 opacity-0 outline-none hover:underline focus-visible:opacity-100 focus-visible:ring-3 focus-visible:ring-base-content/30 group-hover/title:opacity-100 pointer-coarse:opacity-100"
              @click.stop="emit('selectMany', under(row), !allUnder(row))">{{ allUnder(row) ? t('media.unselect') : t('media.select') }}</button>
          </div>

          <!-- Photos and films -->
          <div v-else-if="row.kind === 'tiles'" class="flex" :style="{ gap: `${GAP}px` }">
            <div
              v-for="e in row.items" :key="e.path" :data-path="e.path" :draggable="!pending(e) && renamingPath !== e.path" v-on="events(e)" @mousedown.shift.prevent
              :title="e.name"
              :class="['group relative shrink-0 cursor-pointer overflow-hidden rounded-field bg-base-content/5 select-none touch-manipulation [-webkit-touch-callout:none]', pending(e) && 'pointer-events-none opacity-40']"
              :style="{ width: `${layout.tile}px`, height: `${layout.tile}px` }"
            >
              <FileThumb :file="e" :size="layout.tile > 200 ? 512 : 256" badge :class="['size-full transition-transform duration-150', selected.has(e.path) && 'scale-90 rounded-field']" />
              <!-- Keeps the box readable over any picture. -->
              <span :class="['pointer-events-none absolute inset-x-0 top-0 h-12 bg-gradient-to-b from-black/45 to-transparent transition-opacity', selected.has(e.path) || selected.size ? 'opacity-0' : 'opacity-0 group-hover:opacity-100']" aria-hidden="true" />
              <span v-if="selected.has(e.path)" class="pointer-events-none absolute inset-0 rounded-field ring-2 ring-inset ring-primary" aria-hidden="true" />
              <Checkbox
                :model-value="selected.has(e.path)" :aria-label="t('media.selectNamed', { name: e.name })"
                :class="['absolute top-2 left-2 transition-opacity', selected.has(e.path) ? 'opacity-100' : 'bg-base-100',
                         selected.has(e.path) ? '' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100', selected.size > 0 && 'opacity-100']"
                @click.stop.prevent="emit('selectEntry', e, $event)"
              />
              <Input
                v-if="renamingPath === e.path" :model-value="renameValue" data-rename class="absolute inset-x-1 bottom-1 h-7 w-auto border-primary px-1.5 text-xs"
                @update:model-value="v => emit('update:renameValue', String(v))" @click.stop @keydown.enter="emit('commitRename')" @keydown.escape="emit('cancelRename')" @blur="emit('cancelRename')" @focus="($event.target as HTMLInputElement).select()"
              />
            </div>
          </div>

          <!-- Folders, and the files that are not pictures -->
          <div v-else class="flex" :style="{ gap: `${GAP}px` }">
            <div
              v-for="e in row.items" :key="e.path" :data-path="e.path" :draggable="!pending(e) && renamingPath !== e.path" v-on="events(e)" @mousedown.shift.prevent
              :title="e.name"
              :class="['group flex h-11 min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-field border px-3 select-none transition-colors touch-manipulation [-webkit-touch-callout:none]',
                       folderDrop.over.value === e.path ? 'border-primary bg-primary/15' : selected.has(e.path) ? 'border-primary bg-primary/10' : 'border-base-300 bg-base-100 hover:bg-base-200', pending(e) && 'pointer-events-none opacity-40']"
            >
              <span class="relative size-5 shrink-0">
                <FileTypeIcon :name="e.name" :dir="e.type === 'dir'" :class="['size-5', selected.has(e.path) ? 'opacity-0' : 'group-hover:opacity-0 pointer-coarse:opacity-100']" aria-hidden="true" />
                <Checkbox :model-value="selected.has(e.path)" :aria-label="t('media.selectNamed', { name: e.name })" :class="['absolute inset-0', selected.has(e.path) ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-0']" @click.stop.prevent="emit('selectEntry', e, $event)" />
              </span>
              <Input
                v-if="renamingPath === e.path" :model-value="renameValue" data-rename class="h-7 min-w-0 flex-1 border-primary px-1.5 text-xs"
                @update:model-value="v => emit('update:renameValue', String(v))" @click.stop @keydown.enter="emit('commitRename')" @keydown.escape="emit('cancelRename')" @blur="emit('cancelRename')" @focus="($event.target as HTMLInputElement).select()"
              />
              <span v-else class="truncate text-sm text-base-content">{{ e.name }}</span>
            </div>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>
