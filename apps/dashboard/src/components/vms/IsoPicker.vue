<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowUpIcon, DiscIcon, FolderIcon } from '@lucide/vue'
import Modal from '../ui/Modal.vue'
import { Button } from '@/components/ui/button'
import { trpc } from '../../lib/trpc'
import { isoEntries, parentDir } from '../../lib/vms'
import { formatBytes } from '../../lib/file-details'

// Choose an ISO image on the server: its folders, and only .iso files.
const props = defineProps<{ start: string }>()
const emit = defineEmits<{ close: []; choose: [path: string] }>()
const { t } = useI18n()

type Entry = Awaited<ReturnType<typeof trpc.fs.list.query>>[number]
const dir = ref(props.start)
const entries = ref<Entry[]>([])
const loading = ref(false)
const err = ref('')
const crumbs = computed(() => {
  const parts = dir.value.split('/').filter(Boolean)
  return [{ label: '/', path: '/' }, ...parts.map((p, i) => ({ label: p, path: '/' + parts.slice(0, i + 1).join('/') }))]
})

async function open(path: string) {
  loading.value = true
  err.value = ''
  try {
    entries.value = isoEntries(await trpc.fs.list.query({ path }))
    dir.value = path
  } catch (e) {
    err.value = e instanceof Error ? e.message : String(e)
    if (path !== '/' && !entries.value.length) await open(parentDir(path))
  } finally {
    loading.value = false
  }
}

onMounted(() => void open(props.start))
</script>

<template>
  <Modal :label="t('vmCreate.chooseIso')" panel-class="w-full max-w-lg" :show-close="false" @close="emit('close')">
    <div class="border-b border-base-300 px-5 py-4">
      <h3 class="font-semibold text-base-content">{{ t('vmCreate.chooseIso') }}</h3>
      <nav class="mt-2 flex flex-wrap items-center gap-0.5 font-mono text-xs" :aria-label="t('vmCreate.folder')">
        <template v-for="(c, i) in crumbs" :key="c.path">
          <span v-if="i > 1" class="text-base-content/50" aria-hidden="true">/</span>
          <button type="button" class="rounded px-1 py-0.5 hover:bg-base-200"
            :class="i === crumbs.length - 1 ? 'font-semibold text-base-content' : 'text-base-content/70'" @click="open(c.path)">{{ c.label }}</button>
        </template>
      </nav>
    </div>
    <div class="h-80 overflow-y-auto px-2 py-2" :aria-busy="loading">
      <button v-if="dir !== '/'" type="button" class="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm text-base-content/80 hover:bg-base-200"
        @click="open(parentDir(dir))">
        <ArrowUpIcon class="size-4 shrink-0" aria-hidden="true" />{{ t('vmCreate.up') }}
      </button>
      <p v-if="err" role="alert" class="px-3 py-2 text-xs text-error">{{ err }}</p>
      <p v-else-if="!loading && !entries.length" class="px-3 py-6 text-center text-xs text-base-content/70">{{ t('vmCreate.pickerEmpty') }}</p>
      <button v-for="e in entries" :key="e.path" type="button"
        class="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm hover:bg-base-200"
        @click="e.type === 'dir' ? open(e.path) : emit('choose', e.path)">
        <FolderIcon v-if="e.type === 'dir'" class="size-4 shrink-0 text-base-content/70" aria-hidden="true" />
        <DiscIcon v-else class="size-4 shrink-0 text-info" aria-hidden="true" />
        <span class="min-w-0 flex-1 truncate" :class="e.type === 'file' ? 'font-medium text-base-content' : 'text-base-content/90'">{{ e.name }}</span>
        <span v-if="e.type === 'file' && e.size != null" class="shrink-0 text-2xs tabular-nums text-base-content/70">{{ formatBytes(e.size) }}</span>
      </button>
    </div>
    <div class="flex justify-end border-t border-base-300 px-5 py-3">
      <Button variant="secondary" size="sm" class="min-w-20" @click="emit('close')">{{ t('vmCreate.cancel') }}</Button>
    </div>
  </Modal>
</template>
