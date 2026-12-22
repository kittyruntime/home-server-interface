<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { DownloadIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import FileThumb from '../FileThumb.vue'
import { categoryOf } from '../../../lib/file-category'
import { downloadUrl, previewUrl } from '../../../lib/file-url'
import { trpc } from '../../../lib/trpc'
import { toVtt, type Subtitle } from '../../../lib/subtitles'
import { useThumb } from '../../../lib/thumbs'

// A film or a song in the browser's own player. A long film goes on from where
// it was left on this device; the subtitles beside it are offered.
const props = defineProps<{ file: { path: string; name: string; size: number | null; mtime?: string }; subtitles: Subtitle[] }>()
const emit = defineEmits<{ ended: [] }>()
const { t } = useI18n()

const video = computed(() => categoryOf(props.file.name) === 'video')
const { thumb } = useThumb(() => props.file, () => 512)
const url = ref<string | null>(null)
const failed = ref(false)
const tracks = ref<{ url: string; label: string }[]>([])
const player = ref<HTMLMediaElement | null>(null)

const KEY = 'media-positions'
const LONG = 600 // only what one does not watch in one go
type Positions = Record<string, number>
const positions = (): Positions => { try { return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Positions } catch { return {} } }
function remember() {
  const el = player.value
  if (!el || !video.value || !(el.duration > LONG)) return
  const { [props.file.path]: _, ...others } = positions()
  const at = Math.floor(el.currentTime)
  // Near either end, there is nothing to go back to.
  const next = at > 30 && at < el.duration * 0.95 ? { [props.file.path]: at, ...others } : others
  try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(Object.entries(next).slice(0, 100)))) } catch { /* starts over next time */ }
}
function resume() {
  const el = player.value
  const at = positions()[props.file.path]
  if (el && at && el.duration > LONG && at < el.duration) el.currentTime = at
}

let gone = false
onMounted(async () => {
  window.addEventListener('pagehide', remember)
  try { url.value = await previewUrl(props.file.path) } catch { failed.value = true }
  for (const s of props.subtitles) {
    const text = await trpc.fs.readText.query({ path: s.path }).then(r => r.ok ? r.content : null, () => null)
    if (gone) return
    if (text) tracks.value.push({ url: URL.createObjectURL(new Blob([toVtt(text)], { type: 'text/vtt' })), label: s.label || t('media.subtitles') })
  }
})
onBeforeUnmount(() => {
  gone = true
  remember()
  window.removeEventListener('pagehide', remember)
  for (const s of tracks.value) URL.revokeObjectURL(s.url)
})

async function download() {
  const a = document.createElement('a')
  a.href = await downloadUrl(props.file.path)
  a.download = props.file.name
  a.click()
}
defineExpose({
  toggle: () => { const el = player.value; if (el) void (el.paused ? el.play().catch(() => {}) : el.pause()) },
})
</script>

<template>
  <div class="flex size-full items-center justify-center overflow-hidden">
    <div v-if="failed" class="max-w-md space-y-4 px-6 text-center">
      <p class="text-sm text-white/90">{{ t('media.cannotPlay') }}</p>
      <Button size="sm" variant="secondary" @click="download"><DownloadIcon aria-hidden="true" />{{ t('media.download') }}</Button>
    </div>
    <video
      v-else-if="video" ref="player" :src="url ?? undefined" :poster="thumb?.url ?? undefined" controls autoplay playsinline class="size-full object-contain"
      @loadedmetadata="resume" @pause="remember" @ended="remember(); emit('ended')" @error="failed = !!url"
    >
      <track v-for="s in tracks" :key="s.url" kind="subtitles" :src="s.url" :label="s.label" :srclang="s.label.length === 2 ? s.label : undefined">
    </video>
    <div v-else class="flex w-full max-w-md flex-col items-center gap-6 px-6">
      <FileThumb :file="file" :size="512" icon="size-24 text-white/60" class="aspect-square w-full max-w-72 rounded-box bg-white/10" />
      <p class="w-full truncate text-center text-base font-medium text-white">{{ file.name.replace(/\.[^.]+$/, '') }}</p>
      <audio ref="player" :src="url ?? undefined" controls autoplay class="w-full" @ended="emit('ended')" @error="failed = !!url" />
    </div>
  </div>
</template>
