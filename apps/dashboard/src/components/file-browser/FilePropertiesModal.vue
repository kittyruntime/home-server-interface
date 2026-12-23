<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import FileTypeIcon from './FileTypeIcon.vue'
import CopyPath from './CopyPath.vue'
import PropertiesDetails from './PropertiesDetails.vue'
import PropSection from './PropSection.vue'
import { formatExactBytes } from '../../lib/file-details'
import PlaceIcon from '../PlaceIcon.vue'
import { formatDateTime } from '../../lib/format-date'
import LoadingState from '../ui/LoadingState.vue'
import { ref, computed, onMounted } from 'vue'
import { trpc } from '../../lib/trpc'
import { useAuth } from '../../lib/auth'
import { useAdvancedMode } from '../../lib/advanced-mode'
import { focusPlaceAccess } from '../../lib/app-focus'
import Modal from '../ui/Modal.vue'
import { Button } from '@/components/ui/button'

const { t, locale } = useI18n()

type Entry = { name: string; path: string; type: 'file' | 'dir'; size: number | null; mtime: string }
type Place = { id: string; name: string; path: string; icon?: string | null }

const props = defineProps<{ entry?: Entry; place?: Place
  /** Files here have owners and modes (not on a FAT, exFAT or NTFS drive). */
  permissions?: boolean }>()
const emit  = defineEmits<{ close: []; openPermissions: [path: string] }>()

const { isAdmin } = useAuth()
const { advancedMode } = useAdvancedMode()

// ── state ─────────────────────────────────────────────────────────────────────
const loading = ref(true)
const error   = ref('')

type StatInfo = {
  mode: string; owner: string; group: string; uid: number; gid: number
  type: string; size: number | null; mtime: string; ctime: string
  atime?: string; btime?: string; nlink?: number; linkTarget?: string; mime?: string
}
type DiskInfo = { total: number; free: number; fsType?: string; mountPoint?: string; source?: string }

const stat     = ref<StatInfo | null>(null)
const diskInfo = ref<DiskInfo | null>(null)

// ── derived ───────────────────────────────────────────────────────────────────
const targetPath = computed(() => props.entry?.path ?? props.place?.path ?? '')
const displayName = computed(() => props.entry?.name ?? props.place?.name ?? '')
const isPlace = computed(() => !!props.place)

const ext = computed(() => {
  const name = displayName.value
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
})

const KIND: Record<string, string> = {
  jpg: t('texts.jpegImage'), jpeg: t('texts.jpegImage'), png: t('texts.pngImage'), gif: t('texts.gifImage'),
  webp: t('texts.webpImage'), bmp: t('texts.bitmapImage'), svg: t('texts.svgImage'), ico: t('texts.icon'),
  avif: t('texts.avifImage'), mp4: t('texts.mpeg4Video'), webm: t('texts.webmVideo'), mov: t('texts.quicktimeVideo'),
  mkv: t('texts.mkvVideo'), avi: t('texts.aviVideo'), mp3: t('texts.mp3Audio'), flac: t('texts.flacAudio'),
  wav: t('texts.wavAudio'), ogg: t('texts.oggAudio'), aac: t('texts.aacAudio'), m4a: t('texts.m4aAudio'),
  pdf: t('texts.pdfDocument'), txt: t('texts.plainTextFile'), md: t('texts.markdownFile'), json: t('texts.jsonFile'),
  yaml: t('texts.yamlFile'), yml: t('texts.yamlFile'), xml: t('texts.xmlFile'), csv: t('texts.csvFile'),
  ts: t('texts.typescriptFile'), js: t('texts.javascriptFile'), vue: t('texts.vueComponent'),
  py: t('texts.pythonFile'), go: t('texts.goFile'), sh: t('texts.shellScript'), dockerfile: 'Dockerfile',
  zip: t('texts.zipArchive'), tar: t('texts.tarArchive'), gz: t('texts.gzipArchive'),
}

const kindLabel = computed(() => {
  if (stat.value?.type === 'dir') return isPlace.value ? t('texts.place') : t('texts.folder')
  if (!ext.value) return t('uis.files.FilePropertiesModal.file2')
  return KIND[ext.value] ?? t('uis.files.FilePropertiesModal.file', { p0: ext.value.toUpperCase() })
})

const modeSymbol = computed(() => {
  const mode = stat.value?.mode
  if (!mode) return ''
  const n = parseInt(mode, 8)
  const sym = (shift: number) => {
    const r = (n >> shift) & 4 ? 'r' : '-'
    const w = (n >> shift) & 2 ? 'w' : '-'
    const x = (n >> shift) & 1 ? 'x' : '-'
    return r + w + x
  }
  return sym(6) + sym(3) + sym(0)
})

const location = computed(() => {
  const p = targetPath.value
  const i = p.lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
})

const diskUsed = computed(() => diskInfo.value ? diskInfo.value.total - diskInfo.value.free : 0)
const diskUsedPct = computed(() =>
  diskInfo.value && diskInfo.value.total > 0 ? (diskUsed.value / diskInfo.value.total) * 100 : 0,
)

// ── helpers ───────────────────────────────────────────────────────────────────
function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(2)} GB`
}

// ── load ──────────────────────────────────────────────────────────────────────
onMounted(async () => {
  try {
    const [s, d] = await Promise.all([
      trpc.fs.stat.query({ path: targetPath.value }),
      isPlace.value ? trpc.fs.diskUsage.query({ path: targetPath.value }) : Promise.resolve(null),
    ])
    stat.value = s
    diskInfo.value = d
  } catch (e: any) {
    error.value = e?.message ?? t('uis.files.FilePropertiesModal.failedToLoadProperties')
  } finally {
    loading.value = false
  }
})
</script>

<template>
  <Modal panel-class="w-full max-w-sm" @close="emit('close')">
    <template #header>
      <div class="flex items-center gap-3 min-w-0">
        <!-- Place icon -->
        <PlaceIcon v-if="isPlace" :icon="place?.icon" :root="place?.id === '__root__'" class="size-8 shrink-0 text-2xl text-base-content/70" />
        <!-- Folder icon -->
        <FileTypeIcon v-else-if="entry?.type === 'dir'" :name="displayName" dir class="w-8 h-8 shrink-0" aria-hidden="true" />
        <!-- File icon -->
        <FileTypeIcon v-else :name="displayName" class="w-8 h-8 shrink-0" aria-hidden="true" />
        <div class="min-w-0">
          <div class="text-sm font-semibold text-base-content truncate">{{ displayName }}</div>
          <CopyPath :path="targetPath" class="text-2xs text-base-content/70 font-mono mt-0.5" />
        </div>
      </div>
    </template>

    <!-- Loading -->
    <LoadingState v-if="loading" variant="compact" />

    <!-- Error -->
    <p v-else-if="error" role="alert" class="p-6 status-text text-error"><span class="status-tag">[ERR]</span> {{ error }}</p>

    <!-- Content -->
    <div v-else class="divide-y divide-base-300">

      <!-- Disk usage (Places only) -->
      <PropSection v-if="isPlace && diskInfo" id="storage" :title="t('ui.files.FilePropertiesModal.storage')">
        <progress :class="['progress w-full', diskUsedPct > 90 ? 'progress-error' : 'progress-primary']" :value="Math.min(diskUsedPct, 100)" max="100" :aria-label="t('ui.files.FilePropertiesModal.storage')" />
        <div class="flex justify-between text-xs text-base-content/70">
          <span><span class="text-base-content font-medium">{{ fmtBytes(diskUsed) }}</span> {{ t('texts.used') }}</span>
          <span><span class="text-base-content font-medium">{{ fmtBytes(diskInfo.free) }}</span> {{ t('texts.free') }}</span>
          <span>{{ fmtBytes(diskInfo.total) }} {{ t('texts.total') }}</span>
        </div>
        <dl v-if="diskInfo.fsType || diskInfo.mountPoint" class="space-y-1.5 pt-1 text-sm">
          <div class="flex justify-between gap-4">
            <dt class="text-base-content/70 shrink-0">{{ t('files.details.volume') }}</dt>
            <dd class="min-w-0 truncate text-right"><span class="font-mono text-xs">{{ diskInfo.source || diskInfo.mountPoint }}</span><template v-if="diskInfo.fsType"> · {{ diskInfo.fsType }}</template></dd>
          </div>
        </dl>
      </PropSection>

      <!-- General -->
      <PropSection id="general" :title="t('ui.files.FilePropertiesModal.general')">
        <dl class="space-y-1.5 text-sm">
          <div class="flex justify-between gap-4">
            <dt class="text-base-content/70 shrink-0">{{ t('ui.files.FilePropertiesModal.kind') }}</dt>
            <dd class="text-base-content text-right truncate">{{ kindLabel }}</dd>
          </div>
          <div v-if="stat?.size != null" class="flex justify-between gap-4">
            <dt class="text-base-content/70 shrink-0">{{ t('ui.files.FilePropertiesModal.size') }}</dt>
            <dd class="text-base-content text-right tabular-nums">
              {{ fmtBytes(stat.size) }}
              <span v-if="stat.size >= 1024" class="text-base-content/70">({{ t('files.details.bytes', { n: formatExactBytes(stat.size, locale) }) }})</span>
            </dd>
          </div>
          <div v-if="stat?.mime" class="flex justify-between gap-4">
            <dt class="text-base-content/70 shrink-0">{{ t('files.details.mime') }}</dt>
            <dd class="font-mono text-xs text-base-content text-right truncate">{{ stat.mime }}</dd>
          </div>
          <div v-if="stat?.linkTarget" class="flex justify-between gap-4">
            <dt class="text-base-content/70 shrink-0">{{ t('files.details.linkTarget') }}</dt>
            <dd class="font-mono text-xs text-base-content text-right truncate">{{ stat.linkTarget }}</dd>
          </div>
          <div v-if="!isPlace" class="flex justify-between gap-4">
            <dt class="text-base-content/70 shrink-0">{{ t('ui.files.FilePropertiesModal.location') }}</dt>
            <dd class="text-base-content/80 text-right font-mono text-xs truncate">{{ location }}</dd>
          </div>
        </dl>
      </PropSection>

      <!-- Dates -->
      <PropSection v-if="stat?.mtime" id="dates" :title="t('ui.files.FilePropertiesModal.dates')">
        <dl class="space-y-1.5 text-sm">
          <div class="flex justify-between gap-4">
            <dt class="text-base-content/70 shrink-0">{{ t('ui.files.FilePropertiesModal.modified') }}</dt>
            <dd class="text-base-content text-right">{{ formatDateTime(stat.mtime) }}</dd>
          </div>
          <div v-if="stat.btime" class="flex justify-between gap-4">
            <dt class="text-base-content/70 shrink-0">{{ t('files.details.created') }}</dt>
            <dd class="text-base-content text-right">{{ formatDateTime(stat.btime) }}</dd>
          </div>
          <div v-if="stat.atime" class="flex justify-between gap-4">
            <dt class="text-base-content/70 shrink-0">{{ t('files.details.accessed') }}</dt>
            <dd class="text-base-content text-right">{{ formatDateTime(stat.atime) }}</dd>
          </div>
          <div v-if="stat.ctime" class="flex justify-between gap-4">
            <dt class="text-base-content/70 shrink-0">{{ t('ui.files.FilePropertiesModal.changed') }}</dt>
            <dd class="text-base-content text-right">{{ formatDateTime(stat.ctime) }}</dd>
          </div>
        </dl>
      </PropSection>

      <!-- Permissions -->
      <PropSection v-if="stat" id="permissions" :title="t('ui.files.FilePropertiesModal.permissions')">
        <template #action>
          <!-- A place root's owner, group and ACLs are set by HSI from its access
               settings (#194): a chmod there would be undone, so it links to them. -->
          <Button variant="link"
            v-if="isAdmin && isPlace && place?.id !== '__root__'"
            @click="focusPlaceAccess(place!.id); emit('close')"
            class="h-auto p-0 text-primary"
          >{{ t('ui.files.FilePropertiesModal.manageAccess') }}</Button>
          <Button variant="link"
            v-else-if="isAdmin && !isPlace && permissions !== false"
            @click="emit('openPermissions', targetPath)"
            class="h-auto p-0 text-primary"
          >{{ t('ui.files.FilePropertiesModal.edit') }}</Button>
        </template>
        <dl class="space-y-1.5 text-sm">
          <div class="flex justify-between gap-4">
            <dt class="text-base-content/70 shrink-0">{{ t('ui.files.FilePropertiesModal.mode') }}</dt>
            <dd class="font-mono text-base-content">{{ modeSymbol }} <span class="text-base-content/70">({{ stat.mode }})</span></dd>
          </div>
          <div class="flex justify-between gap-4">
            <dt class="text-base-content/70 shrink-0">{{ t('ui.files.FilePropertiesModal.owner') }}</dt>
            <dd class="font-mono text-base-content">{{ stat.owner }}</dd>
          </div>
          <div class="flex justify-between gap-4">
            <dt class="text-base-content/70 shrink-0">{{ t('ui.files.FilePropertiesModal.group') }}</dt>
            <dd class="font-mono text-base-content">{{ stat.group }}</dd>
          </div>
          <template v-if="advancedMode">
            <div class="flex justify-between gap-4">
              <dt class="text-base-content/70 shrink-0">{{ t('ui.files.FilePropertiesModal.uidGid') }}</dt>
              <dd class="font-mono text-base-content">{{ stat.uid }} / {{ stat.gid }}</dd>
            </div>
            <div v-if="stat.nlink" class="flex justify-between gap-4">
              <dt class="text-base-content/70 shrink-0">{{ t('files.details.links') }}</dt>
              <dd class="text-base-content tabular-nums">{{ stat.nlink }}</dd>
            </div>
          </template>
        </dl>
      </PropSection>

      <PropertiesDetails v-if="stat" :path="targetPath" :is-dir="stat.type === 'dir'" :mime="stat.mime" />

    </div>

    <template #footer>
      <div class="flex-1" />
      <Button variant="ghost" size="sm" @click="emit('close')">{{ t('ui.files.FilePropertiesModal.close') }}</Button>
    </template>
  </Modal>
</template>
