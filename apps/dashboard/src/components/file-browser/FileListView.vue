<script setup lang="ts">
import { onBeforeUnmount, ref, toRef } from 'vue'
import { useNarrow } from '../../lib/viewport'
import { useVirtualRows } from '../../lib/virtual-rows'
import { slowClick } from '../../lib/slow-click'
import { isTouchClick } from '../../lib/touch'
import { endFileDrag, useFolderDrop, type DropAction } from '../../lib/file-drag'
import { extensionOf, type Column, type SortField } from '../../lib/file-sort'
import FileThumb from './FileThumb.vue'
import FileTypeIcon from './FileTypeIcon.vue'
import { Button } from '@/components/ui/button'
import SortableHeader from '../ui/SortableHeader.vue'
import { Input } from '@/components/ui/input'
import { EyeIcon, FileTextIcon, PencilIcon } from '@lucide/vue'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Checkbox } from '@/components/ui/checkbox'
import { formatDay } from '../../lib/format-date'
import LoadingSpinner from '../ui/LoadingSpinner.vue'
import type { Transfer } from '../../lib/uploads'

type Entry = { name: string; path: string; type: 'dir' | 'file'; size: number | null; mtime: string }

const props = defineProps<{
  entries: Entry[]
  selected: Set<string>
  renamingPath: string | null
  renameValue: string
  pendingPaths?: string[]
  creatingFolder?: boolean
  creatingFile?: boolean
  uploadTasks?: Transfer[]
  sortField?: SortField
  sortDir?: 'asc' | 'desc'
  /** Optional columns shown after the name (#196). */
  columns?: Column[]
}>()

const shown = (c: Column) => (props.columns ?? ['size', 'modified']).includes(c)

const emit = defineEmits<{
  'dragStart': [entry: Entry, event: DragEvent]
  'dropInto': [dir: string, paths: string[], action: DropAction]
  'rowClick': [entry: Entry, event: MouseEvent]
  'rowDblClick': [entry: Entry]
  'selectEntry': [entry: Entry, event: MouseEvent]
  'contextmenu': [entry: Entry, event: MouseEvent]
  'startRename': [entry: Entry]
  'commitRename': []
  'cancelRename': []
  'update:renameValue': [value: string]
  'selectAll': []
  'clearSelection': []
  'openFile': [entry: Entry]
  'setSort': [field: SortField]
}>()

// A double click on the row opens; a click on the name of the item already
// selected alone renames it after a pause (a touch tap opens, the pencil renames).
// One layout rendered (phone cards or the table), and only the items near the
// screen: a folder of thousands of files stays responsive.
const narrow = useNarrow()
const listRoot = ref<HTMLElement | null>(null)
const setRoot = (el: unknown) => { listRoot.value = el instanceof HTMLElement ? el : ((el as { $el?: unknown } | null)?.$el as HTMLElement | null) ?? null }
const { visible, range, reveal } = useVirtualRows(toRef(props, 'entries'), listRoot, {
  estimate: 43,
  rowHeight: () => listRoot.value?.querySelector('[data-path]')?.getBoundingClientRect().height ?? null,
})
/** Scrolls the item into view (the keyboard moves to items not rendered yet). */
function revealPath(path: string) { reveal(props.entries.findIndex(e => e.path === path)) }
defineExpose({ revealPath })

const nameClick = slowClick()
onBeforeUnmount(() => nameClick.cancel())
function onNameClick(entry: Entry, e: MouseEvent) {
  if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || isTouchClick(e)) return
  if (props.selected.size === 1 && props.selected.has(entry.path)) nameClick.arm(() => emit('startRename', entry))
}

// Folders take items dragged onto them (moved there).
const folderDrop = useFolderDrop((dir, paths, action) => emit('dropInto', dir, paths, action))

function formatSize(bytes: number | null): string {
  if (bytes === null) return '-'
  if (bytes === 0)    return '0 B'
  if (bytes < 1024)   return bytes + ' B'
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KB'
  if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + ' MB'
  return (bytes / 1024 ** 3).toFixed(2) + ' GB'
}

function fileExt(name: string): string {
  return extensionOf(name).toUpperCase()
}
</script>

<template>
  <!-- Mobile: cards instead of a table that has nowhere to shrink to. -->
  <div v-if="narrow" :ref="setRoot" class="divide-y divide-base-300">
    <div v-for="t in uploadTasks" :key="t.id" class="flex items-center gap-2.5 px-3 py-2.5 min-w-0">
      <FileTypeIcon :name="t.name" plain class="w-4 h-4 shrink-0" :class="t.status === 'error' ? 'text-error' : t.status === 'paused' ? 'text-warning' : 'text-base-content/70'" aria-hidden="true" />
      <span class="flex-1 min-w-0 truncate text-sm select-none" :class="t.status === 'error' ? 'text-error' : 'text-base-content/80'">{{ t.name }}</span>
      <span v-if="t.status === 'error'" class="text-2xs text-error shrink-0">{{ t.error }}</span>
      <span v-else-if="t.status === 'paused'" class="text-2xs text-warning shrink-0">{{ $t('ui.files.FileListView.paused') }}</span>
      <LoadingSpinner v-else-if="t.status === 'uploading' || t.status === 'verifying' || t.status === 'queued' || t.status === 'running'" class="text-sm text-base-content/70 shrink-0" />
    </div>

    <div v-if="creatingFolder" class="flex items-center gap-2.5 px-3 py-2.5 opacity-60">
      <FileTypeIcon name="" dir class="w-4 h-4 shrink-0" aria-hidden="true" />
      <span class="flex-1 text-sm italic text-base-content/70 select-none">{{ $t('ui.files.FileListView.newFolder') }}</span>
      <LoadingSpinner class="text-sm text-base-content/70 shrink-0" />
    </div>
    <div v-if="creatingFile" class="flex items-center gap-2.5 px-3 py-2.5 opacity-60">
      <FileTextIcon class="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
      <span class="flex-1 text-sm italic text-base-content/70 select-none">{{ $t('ui.files.FileListView.newFile') }}</span>
      <LoadingSpinner class="text-sm text-base-content/70 shrink-0" />
    </div>

    <div v-if="range.padTop" :style="{ height: `${range.padTop}px` }" aria-hidden="true" />
    <article
      v-for="entry in visible"
      :key="entry.path"
      :data-path="entry.path"
      @click.stop="pendingPaths?.includes(entry.path) ? undefined : emit('rowClick', entry, $event)"
      @contextmenu="pendingPaths?.includes(entry.path) ? ($event.preventDefault(), $event.stopPropagation()) : emit('contextmenu', entry, $event)"
      :class="['relative flex items-center gap-2.5 px-3 py-2.5 min-w-0 transition-colors select-none [-webkit-touch-callout:none] touch-manipulation',
               pendingPaths?.includes(entry.path) ? 'opacity-40 pointer-events-none' : '',
               selected.has(entry.path) && !pendingPaths?.includes(entry.path) ? 'bg-primary/10' : 'active:bg-base-200']"
    >
      <div
        @click.stop="emit('selectEntry', entry, $event)"
        class="touch-target -m-2 grid shrink-0 place-items-center"
        :aria-label="$t('media.selectNamed', { name: entry.name })"
      >
        <Checkbox :model-value="selected.has(entry.path)" tabindex="-1" aria-hidden="true" class="pointer-events-none" />
      </div>

      <FileTypeIcon v-if="entry.type === 'dir'" :name="entry.name" dir class="-ml-0.5 mr-0.5 size-5 shrink-0" aria-hidden="true" />
      <FileThumb v-else :file="entry" icon="size-4" class="-my-1.5 -ml-1 size-6 shrink-0 rounded-sm" />

      <template v-if="renamingPath === entry.path">
        <Input
          :model-value="renameValue"
          @update:model-value="v => emit('update:renameValue', String(v))"
          @click.stop
          @keydown.enter="emit('commitRename')"
          @keydown.escape="emit('cancelRename')"
          @blur="emit('cancelRename')"
          @focus="($event.target as HTMLInputElement).select()"
          autofocus
          data-rename
          class="min-w-0 flex-1 rounded-sm border border-primary bg-base-100 px-2 py-0.5 text-sm text-base-content focus:outline-none"
        />
      </template>
      <div v-else class="min-w-0 flex-1">
        <div class="truncate text-sm select-none" :class="entry.type === 'dir' ? 'text-base-content' : 'text-base-content/80'">{{ entry.name }}</div>
        <div v-if="entry.type === 'file'" class="text-2xs text-base-content/70 tabular-nums">
          {{ formatSize(entry.size) }} · {{ formatDay(entry.mtime) }}
        </div>
      </div>
      <LoadingSpinner v-if="pendingPaths?.includes(entry.path)" class="text-sm shrink-0 text-base-content/70" />
      <Button
        v-else-if="renamingPath !== entry.path"
        variant="ghost" size="icon-sm"
        class="touch-target shrink-0 text-base-content/70"
        :aria-label="`${$t('ui.files.FileBrowserPanel.rename')} ${entry.name}`"
        @click.stop="emit('startRename', entry)"
      >
        <PencilIcon class="size-4" aria-hidden="true" />
      </Button>
    </article>
    <div v-if="range.padBottom" :style="{ height: `${range.padBottom}px` }" aria-hidden="true" />
  </div>

  <!-- Desktop / tablet: sortable table -->
  <Table v-if="!narrow" container-class="overflow-visible" class="w-full text-sm">
    <TableHeader class="sticky top-0 bg-base-100 border-b border-base-300 z-10">
      <TableRow class="text-left text-xs uppercase tracking-caps text-base-content/70">
        <TableHead class="pl-3 pr-1 py-2.5 w-7">
          <Checkbox
            :model-value="selected.size > 0 && selected.size < entries.length ? 'indeterminate' : selected.size === entries.length && entries.length > 0"
            :aria-label="$t('ui.files.FileListView.selectAll')"

            @click.stop
            @update:model-value="selected.size > 0 ? emit('clearSelection') : emit('selectAll')"
          />
        </TableHead>
        <TableHead class="px-3 py-2.5 font-medium">
          <SortableHeader :active="sortField === 'name'" :dir="sortDir ?? 'asc'" @click="emit('setSort', 'name')">{{ $t('ui.files.FileListView.name') }}</SortableHeader>
        </TableHead>
        <TableHead v-if="shown('size')" class="px-3 py-2.5 font-medium text-right">
          <SortableHeader :active="sortField === 'size'" :dir="sortDir ?? 'asc'" class="ml-auto" @click="emit('setSort', 'size')">{{ $t('ui.files.FileListView.size') }}</SortableHeader>
        </TableHead>
        <TableHead v-if="shown('modified')" class="px-3 py-2.5 font-medium text-right">
          <SortableHeader :active="sortField === 'modified'" :dir="sortDir ?? 'asc'" class="ml-auto" @click="emit('setSort', 'modified')">{{ $t('ui.files.FileListView.modified') }}</SortableHeader>
        </TableHead>
        <TableHead v-if="shown('type')" class="px-3 py-2.5 font-medium">
          <SortableHeader :active="sortField === 'type'" :dir="sortDir ?? 'asc'" @click="emit('setSort', 'type')">{{ $t('files.display.column.type') }}</SortableHeader>
        </TableHead>
      </TableRow>
    </TableHeader>
    <TableBody :ref="setRoot" class="divide-y divide-base-300">
      <!-- Upload rows (progress lives in the Transfers tray; this is a placeholder) -->
      <TableRow v-for="t in uploadTasks" :key="t.id" class="group">
        <TableCell class="pl-3 pr-1 py-2.5 w-7" />
        <TableCell class="px-3 py-2.5" :colspan="1 + (columns ?? ['size', 'modified']).length">
          <div class="flex items-center gap-2.5 min-w-0">
            <FileTypeIcon :name="t.name" plain class="w-4 h-4 shrink-0" :class="t.status === 'error' ? 'text-error' : t.status === 'paused' ? 'text-warning' : 'text-base-content/70'" aria-hidden="true" />
            <span class="text-sm truncate select-none"
              :class="t.status === 'error' ? 'text-error' : 'text-base-content/80'">
              {{ t.name }}
            </span>
            <span v-if="t.status === 'error'" class="text-2xs text-error shrink-0">{{ t.error }}</span>
            <span v-else-if="t.status === 'paused'" class="text-2xs text-warning shrink-0">{{ $t('ui.files.FileListView.paused') }}</span>
            <LoadingSpinner v-else-if="t.status === 'uploading' || t.status === 'verifying' || t.status === 'queued' || t.status === 'running'" class="text-sm text-base-content/70 shrink-0" />
          </div>
        </TableCell>
      </TableRow>

      <!-- Ghost row while creating a folder -->
      <TableRow v-if="creatingFolder" class="opacity-60">
        <TableCell class="pl-3 pr-1 py-2.5 w-7" />
        <TableCell class="px-3 py-2.5">
          <div class="flex items-center gap-2.5">
            <FileTypeIcon name="" dir class="w-4 h-4 shrink-0" aria-hidden="true" />
            <span class="text-base-content/70 text-sm italic select-none">{{ $t('ui.files.FileListView.newFolder') }}</span>
            <LoadingSpinner class="text-sm text-base-content/70 shrink-0" />
          </div>
        </TableCell>
        <TableCell v-for="c in (columns ?? ['size', 'modified'])" :key="c" />
      </TableRow>

      <!-- Ghost row while creating a file -->
      <TableRow v-if="creatingFile" class="opacity-60">
        <TableCell class="pl-3 pr-1 py-2.5 w-7" />
        <TableCell class="px-3 py-2.5">
          <div class="flex items-center gap-2.5">
            <FileTextIcon class="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
            <span class="text-base-content/70 text-sm italic select-none">{{ $t('ui.files.FileListView.newFile') }}</span>
            <LoadingSpinner class="text-sm text-base-content/70 shrink-0" />
          </div>
        </TableCell>
        <TableCell v-for="c in (columns ?? ['size', 'modified'])" :key="c" />
      </TableRow>

      <!-- Rows out of view are left out: these spacers keep the scroll height. -->
      <tr v-if="range.padTop" aria-hidden="true"><td :colspan="99" class="p-0" :style="{ height: `${range.padTop}px` }" /></tr>
      <TableRow
        v-for="entry in visible"
        :key="entry.path"
        :data-path="entry.path"
        :draggable="renamingPath !== entry.path && !pendingPaths?.includes(entry.path)"
        @dragstart="emit('dragStart', entry, $event)"
        @dragend="endFileDrag()"
        @dragover="entry.type === 'dir' && folderDrop.onDragOver(entry.path, $event)"
        @dragleave="folderDrop.onDragLeave(entry.path)"
        @drop="entry.type === 'dir' && folderDrop.onDrop(entry.path, $event)"
        @click.stop="pendingPaths?.includes(entry.path) ? undefined : emit('rowClick', entry, $event)"
        @dblclick.stop="pendingPaths?.includes(entry.path) ? undefined : emit('rowDblClick', entry)"
        @contextmenu="pendingPaths?.includes(entry.path) ? ($event.preventDefault(), $event.stopPropagation()) : emit('contextmenu', entry, $event)"
        @mousedown.shift.prevent
        :class="['group transition-colors [-webkit-touch-callout:none]',
                 pendingPaths?.includes(entry.path)
                   ? 'opacity-40 pointer-events-none'
                   : entry.type === 'dir' ? 'cursor-pointer hover:bg-base-200' : 'cursor-default hover:bg-base-200',
                 selected.has(entry.path) && !pendingPaths?.includes(entry.path) ? 'bg-primary/10' : '',
                 folderDrop.over.value === entry.path ? 'bg-primary/15 outline-2 -outline-offset-2 outline-primary' : '']"
      >
        <!-- Checkbox -->
        <TableCell class="pl-3 pr-1 py-2.5 w-7" @click.stop>
          <Checkbox
            :model-value="selected.has(entry.path)"
            :aria-label="$t('media.selectNamed', { name: entry.name })"
            :class="['transition-opacity', selected.has(entry.path) ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 pointer-coarse:opacity-100 focus-visible:opacity-100']"
            @click.prevent="emit('selectEntry', entry, $event)"
          />
        </TableCell>

        <!-- Name -->
        <TableCell class="px-3 py-2.5">
          <div class="flex items-center gap-2.5">
            <FileTypeIcon v-if="entry.type === 'dir'" :name="entry.name" dir class="-ml-0.5 mr-0.5 size-5 shrink-0" aria-hidden="true" />
            <FileThumb v-else :file="entry" icon="size-4" class="-my-1.5 -ml-1 size-6 shrink-0 rounded-sm" />

            <template v-if="renamingPath === entry.path">
              <Input
                :model-value="renameValue"
                @update:model-value="v => emit('update:renameValue', String(v))"
                @click.stop
                @keydown.enter="emit('commitRename')"
                @keydown.escape="emit('cancelRename')"
                @blur="emit('cancelRename')"
                @focus="($event.target as HTMLInputElement).select()"
                autofocus
                data-rename
                class="h-7 min-w-0 flex-1 border-primary px-2 py-0.5"
              />
            </template>
            <template v-else>
              <span
                @click="onNameClick(entry, $event)"
                :title="entry.name"
                :class="['transition-colors truncate select-none',
                         entry.type === 'dir'
                           ? 'text-base-content hover:text-primary'
                           : 'text-base-content/80 hover:text-base-content']">
                {{ entry.name }}
              </span>
              <span v-if="entry.type === 'file' && fileExt(entry.name)" class="text-base-content/70 text-2xs font-mono shrink-0">
                {{ fileExt(entry.name) }}
              </span>
              <Button
                v-if="entry.type === 'file'"
                variant="ghost" size="icon-xs"
                @click.stop="emit('openFile', entry)"
                :tooltip="$t('ui.files.FileListView.preview')"
                :aria-label="`${$t('ui.files.FileListView.preview')} ${entry.name}`"
                class="shrink-0 text-base-content/70 opacity-0 hover:text-primary focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
              >
                <EyeIcon class="size-4" aria-hidden="true" />
              </Button>
              <!-- A touch screen has no double click to rename -->
              <Button
                variant="ghost" size="icon-xs"
                @click.stop="emit('startRename', entry)"
                :aria-label="`${$t('ui.files.FileBrowserPanel.rename')} ${entry.name}`"
                class="hidden pointer-coarse:inline-flex shrink-0 text-base-content/70"
              >
                <PencilIcon class="size-4" aria-hidden="true" />
              </Button>
            </template>
          </div>
        </TableCell>

        <TableCell v-if="shown('size')" class="px-3 py-2.5 text-right text-base-content/70 text-xs tabular-nums">
          <LoadingSpinner v-if="pendingPaths?.includes(entry.path)" class="text-sm ml-auto text-base-content/70" />
          <template v-else>{{ formatSize(entry.size) }}</template>
        </TableCell>
        <TableCell v-if="shown('modified')" class="px-3 py-2.5 text-right text-base-content/70 text-xs tabular-nums">{{ formatDay(entry.mtime) }}</TableCell>
        <TableCell v-if="shown('type')" class="px-3 py-2.5 text-base-content/70 text-xs">{{ entry.type === 'dir' ? $t('ui.files.FileListView.folder') : (fileExt(entry.name) || '-') }}</TableCell>
      </TableRow>
      <tr v-if="range.padBottom" aria-hidden="true"><td :colspan="99" class="p-0" :style="{ height: `${range.padBottom}px` }" /></tr>
    </TableBody>
  </Table>
</template>
