<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, onMounted, ref } from 'vue'
import { FileIcon, FolderIcon, HistoryIcon, LinkIcon } from '@lucide/vue'
import Modal from '../ui/Modal.vue'
import { Button } from '@/components/ui/button'
import LoadingState from '../ui/LoadingState.vue'
import { trpc } from '../../lib/trpc'
import { useToast } from '../../lib/toast'
import { formatBytes } from '../../lib/file-details'
import { formatDateTime } from '../../lib/format-date'

// The previous versions of a file or a folder, from the snapshots of its
// volume, read with the user's own rights. A file version is restored as a
// copy beside the current file; a folder version is browsed to find a file
// that changed or was deleted.
const props = defineProps<{ path: string; kind: 'file' | 'dir' }>()
const emit = defineEmits<{ close: []; restored: [] }>()
const { t } = useI18n()
const toast = useToast()

type Version = { snapshot: string; engine: 'zfs' | 'lvm'; created: number; kind: 'file' | 'dir'; size: number; mtime: number }
type Entry = { name: string; kind: string; size: number; mtime: number }

const versions = ref<Version[]>([])
const loading = ref(true)
const error = ref('')
const restoring = ref('')

// Browsing a folder version: the snapshot and the folder shown in it.
const browsing = ref<Version | null>(null)
const sub = ref('')
const entries = ref<Entry[]>([])
const truncated = ref(false)

const name = computed(() => props.path.split('/').filter(Boolean).pop() ?? props.path)
const browsedPath = computed(() => sub.value ? `${props.path}/${sub.value}` : props.path)

onMounted(async () => {
  try {
    versions.value = (await trpc.fs.versions.query({ path: props.path })).versions
  } catch (e: any) {
    error.value = e?.message ?? t('files.versions.failed')
  } finally {
    loading.value = false
  }
})

async function browse(v: Version, rel = '') {
  loading.value = true
  error.value = ''
  try {
    const r = await trpc.fs.versionLs.query({ path: rel ? `${props.path}/${rel}` : props.path, snapshot: v.snapshot })
    browsing.value = v
    sub.value = rel
    entries.value = [...r.entries].sort((a, b) => Number(b.kind === 'dir') - Number(a.kind === 'dir') || a.name.localeCompare(b.name))
    truncated.value = r.truncated
  } catch (e: any) {
    error.value = e?.message ?? t('files.versions.failed')
  } finally {
    loading.value = false
  }
}

function back() {
  browsing.value = null
  sub.value = ''
  error.value = ''
}

const crumbs = computed(() => {
  const parts = sub.value.split('/').filter(Boolean)
  return parts.map((p, i) => ({ name: p, rel: parts.slice(0, i + 1).join('/') }))
})

async function restore(path: string, snapshot: string) {
  restoring.value = path + '@' + snapshot
  try {
    const r = await trpc.fs.versionRestore.mutate({ path, snapshot })
    toast.success(t('files.versions.restored', { name: r.name }))
    emit('restored')
  } catch (e: any) {
    toast.error(e?.message ?? t('files.versions.failed'))
  } finally {
    restoring.value = ''
  }
}
</script>

<template>
  <Modal :label="t('files.versions.title', { name })" panel-class="w-full max-w-2xl" @close="emit('close')">
    <template #header>
      <div class="min-w-0">
        <h3 class="flex items-center gap-2 text-sm font-semibold text-base-content">
          <HistoryIcon class="size-4 shrink-0" aria-hidden="true" />
          <span class="truncate">{{ t('files.versions.title', { name }) }}</span>
        </h3>
        <nav v-if="browsing" class="mt-2 flex flex-wrap items-center gap-1 text-sm" :aria-label="t('files.versions.title', { name })">
          <button type="button" class="link link-hover" @click="back">{{ t('files.versions.back') }}</button>
          <span class="text-base-content/50">/</span>
          <button type="button" class="link link-hover" @click="browse(browsing!, '')">{{ t('files.versions.snapshotOf', { date: formatDateTime(browsing.created * 1000) }) }}</button>
          <template v-for="c in crumbs" :key="c.rel">
            <span class="text-base-content/50">/</span>
            <button type="button" class="link link-hover break-all" @click="browse(browsing!, c.rel)">{{ c.name }}</button>
          </template>
        </nav>
      </div>
    </template>

    <div class="max-h-[60vh] overflow-y-auto p-2">
      <LoadingState v-if="loading" variant="block" />
      <p v-else-if="error" class="p-3 text-sm text-error">{{ error }}</p>

      <!-- One folder of a snapshot -->
      <template v-else-if="browsing">
        <p v-if="!entries.length" class="p-3 text-sm text-base-content/70">{{ t('files.versions.emptyFolder') }}</p>
        <ul v-else>
          <li v-for="e in entries" :key="e.name" class="flex min-h-11 items-center gap-2 rounded-sm px-2 py-1.5 hover:bg-base-200">
            <component :is="e.kind === 'dir' ? FolderIcon : e.kind === 'link' ? LinkIcon : FileIcon" class="size-4 shrink-0 text-base-content/70" aria-hidden="true" />
            <button v-if="e.kind === 'dir'" type="button" class="min-w-0 flex-1 truncate text-left text-sm link link-hover" @click="browse(browsing!, sub ? `${sub}/${e.name}` : e.name)">{{ e.name }}</button>
            <span v-else class="min-w-0 flex-1 truncate text-sm">{{ e.name }}</span>
            <span class="hidden shrink-0 text-xs text-base-content/70 tabular-nums sm:inline">{{ e.kind === 'file' ? formatBytes(e.size) : '' }}</span>
            <span class="hidden shrink-0 text-xs text-base-content/70 md:inline">{{ formatDateTime(e.mtime * 1000) }}</span>
            <Button
              v-if="e.kind === 'file'" variant="ghost" size="xs" class="shrink-0"
              :disabled="!!restoring" @click="restore(`${browsedPath}/${e.name}`, browsing!.snapshot)"
            >{{ t('files.versions.restore') }}</Button>
          </li>
        </ul>
        <p v-if="truncated" class="p-3 text-xs text-warning">{{ t('files.versions.truncated') }}</p>
      </template>

      <!-- The versions -->
      <p v-else-if="!versions.length" class="p-3 text-sm text-base-content/70">{{ t('files.versions.none') }}</p>
      <ul v-else class="divide-y divide-base-300">
        <li v-for="v in versions" :key="v.snapshot" class="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-2 py-2">
          <div class="min-w-0 flex-1">
            <p class="text-sm font-medium text-base-content">{{ t('files.versions.snapshotOf', { date: formatDateTime(v.created * 1000) }) }}</p>
            <p class="text-xs text-base-content/70">
              {{ t('files.versions.modified', { date: formatDateTime(v.mtime * 1000) }) }}
              <template v-if="v.kind === 'file'"> · <span class="tabular-nums">{{ formatBytes(v.size) }}</span></template>
              · {{ t(`files.versions.engine.${v.engine}`) }}
            </p>
          </div>
          <Button v-if="v.kind === 'dir'" variant="outline" size="sm" class="shrink-0" @click="browse(v)">{{ t('files.versions.browse') }}</Button>
          <Button
            v-else variant="outline" size="sm" class="shrink-0"
            :disabled="!!restoring" @click="restore(path, v.snapshot)"
          >{{ t('files.versions.restore') }}</Button>
        </li>
      </ul>
    </div>
    <p class="border-t border-base-300 px-5 py-3 text-xs text-base-content/70">{{ t('files.versions.hint') }}</p>
  </Modal>
</template>
