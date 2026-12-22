<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronLeftIcon, ChevronRightIcon, DownloadIcon, InfoIcon, MaximizeIcon, MinusIcon, PauseIcon, PlayIcon, PlusIcon, Share2Icon, Trash2Icon, XIcon } from '@lucide/vue'
import ViewerImage from './ViewerImage.vue'
import ViewerInfo from './ViewerInfo.vue'
import ViewerPlayer from './ViewerPlayer.vue'
import ViewerButton from './ViewerButton.vue'
import { categoryOf } from '../../../lib/file-category'
import { subtitlesFor } from '../../../lib/subtitles'
import { warmThumb } from '../../../lib/thumbs'
import { raiseToasts } from '../../../lib/toast-layer'

// Photos, films and music over the whole screen, one after the other, in the
// order of the folder.
type Entry = { name: string; path: string; type: 'dir' | 'file'; size: number | null; mtime: string }
const props = defineProps<{
  /** What it goes through. */
  items: Entry[]
  /** The path it opens on. */
  start: string
  /** Everything in the folder, for the subtitles beside a film. */
  folder: Entry[]
  toTrash?: boolean
}>()
const emit = defineEmits<{ close: [last: string]; download: [entry: Entry]; share: [entry: Entry]; remove: [entry: Entry] }>()
const { t } = useI18n()

const SLIDE_MS = 4000
// A popover rather than a modal dialog: a modal makes the notifications above
// it inert, and the Undo of a deletion is in one.
const layer = ref<HTMLElement | null>(null)
const path = ref(props.start)
const index = computed(() => props.items.findIndex(i => i.path === path.value))
const current = computed(() => props.items[index.value])
const image = computed(() => !!current.value && categoryOf(current.value.name) === 'image')
const zoomed = ref(false)
const info = ref(false)
const picture = ref<InstanceType<typeof ViewerImage> | null>(null)
const player = ref<InstanceType<typeof ViewerPlayer> | null>(null)

// What is shown may be deleted or moved away: the one that took its place is next.
let at = index.value
watch(() => props.items, items => {
  if (items.some(i => i.path === path.value)) return
  const next = items[Math.min(at, items.length - 1)]
  if (next) path.value = next.path
  else close()
})
watch(index, i => {
  if (i < 0) return
  at = i
  zoomed.value = false
  for (const near of [props.items[i + 1], props.items[i - 1]]) if (near && categoryOf(near.name) === 'image') warmThumb(near, 2048)
}, { immediate: true })

function go(by: number): boolean {
  const next = props.items[index.value + by]
  if (!next) return false
  path.value = next.path
  return true
}

// ── slideshow ────────────────────────────────────────────────────────────────
const playing = ref(false)
const photos = computed(() => props.items.filter(i => categoryOf(i.name) === 'image').length)
let slide: ReturnType<typeof setTimeout> | undefined
watch([playing, path], () => {
  clearTimeout(slide)
  if (playing.value && image.value) slide = setTimeout(() => { if (!go(1)) playing.value = false }, SLIDE_MS)
})
// A song or a film leads to the next one of its kind; the slideshow goes on.
function onEnded() {
  const next = props.items[index.value + 1]
  if (next && (playing.value || (categoryOf(current.value!.name) === 'audio' && categoryOf(next.name) === 'audio'))) go(1)
}

// ── controls, out of the way while one looks ────────────────────────────────
const idle = ref(false)
let hide: ReturnType<typeof setTimeout> | undefined
function wake() {
  idle.value = false
  clearTimeout(hide)
  hide = setTimeout(() => { idle.value = image.value && !info.value }, 3000)
}
watch([path, info], wake)

function fullscreen() {
  void (document.fullscreenElement ? document.exitFullscreen() : layer.value?.requestFullscreen?.())?.catch(() => {})
}

function onKey(e: KeyboardEvent) {
  if (e.ctrlKey || e.metaKey || e.altKey) return
  // Another dialog on top (a confirmation, a share) has the keys.
  if (document.querySelector('dialog[open]')) return
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); return close() }
  if (e.key === 'Tab') return keepFocus(e)
  const inPlayer = e.target instanceof HTMLMediaElement
  const does: Record<string, () => void> = {
    'ArrowRight': () => { go(1) }, 'ArrowLeft': () => { go(-1) }, 'Home': () => { go(-index.value) }, 'End': () => { go(props.items.length - 1 - index.value) },
    ' ': () => { if (image.value) playing.value = !playing.value; else player.value?.toggle() },
    '+': () => picture.value?.zoomBy(1.4), '=': () => picture.value?.zoomBy(1.4), '-': () => picture.value?.zoomBy(1 / 1.4), '0': () => picture.value?.fit(),
    'i': () => { info.value = !info.value }, 'f': fullscreen, 'Delete': () => { if (current.value) emit('remove', current.value) },
  }
  const act = does[e.key.length === 1 ? e.key.toLowerCase() : e.key]
  // The player has its own arrows (seek) and space once it has the focus; a
  // button keeps its space.
  if (!act || (inPlayer && e.key !== 'Delete' && e.key !== 'i') || (e.key === ' ' && e.target instanceof HTMLButtonElement)) return
  e.preventDefault()
  wake()
  act()
}

/** Tab goes round the viewer, not to the page under it. */
function keepFocus(e: KeyboardEvent) {
  const stops = [...layer.value?.querySelectorAll<HTMLElement>('button:not(:disabled), video, audio') ?? []].filter(el => el.offsetParent !== null || el.getClientRects().length > 0)
  if (!stops.length) return
  const i = stops.indexOf(document.activeElement as HTMLElement)
  const inside = !!layer.value?.contains(document.activeElement)
  if (inside && i >= 0 && (e.shiftKey ? i > 0 : i < stops.length - 1)) return
  e.preventDefault()
  stops.at(e.shiftKey ? -1 : 0)!.focus()
}

let opener: Element | null = null
let closing = false
function close() {
  if (closing) return
  closing = true
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
  layer.value?.hidePopover?.()
  if (opener instanceof HTMLElement) opener.focus({ preventScroll: true })
  emit('close', path.value)
}
onMounted(() => {
  opener = document.activeElement
  layer.value?.showPopover?.()
  raiseToasts()
  // Before the tooltip of a focused button, which would take the first Escape.
  window.addEventListener('keydown', onKey, true)
  wake()
  void nextTick(() => layer.value?.focus())
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey, true)
  clearTimeout(slide)
  clearTimeout(hide)
})
</script>

<template>
  <!-- Always dark, whatever the theme: a picture is judged against black. -->
  <div
    ref="layer" popover="manual" data-viewer role="dialog" aria-modal="true" tabindex="-1" :aria-label="current?.name" class="m-0 h-dvh max-h-none w-screen max-w-none overflow-hidden border-0 bg-black p-0 text-white outline-none"
    @click.stop @contextmenu.stop @pointermove="wake" @pointerdown="wake"
  >
    <div v-if="current" class="flex size-full">
      <div class="relative min-w-0 flex-1">
        <div class="absolute inset-0">
          <ViewerImage v-if="image" ref="picture" :key="current.path" :file="current" @swipe="go" @tap="idle = !idle" @zoomed="v => zoomed = v" />
          <ViewerPlayer v-else ref="player" :key="`p:${current.path}`" :file="current" :subtitles="subtitlesFor(current.name, folder)" @ended="onEnded" />
        </div>

        <div :class="['pointer-events-none absolute inset-x-0 top-0 flex items-center gap-1 bg-gradient-to-b from-black/70 to-transparent px-3 pt-[max(0.5rem,env(safe-area-inset-top))] pb-8 transition-opacity duration-200 *:pointer-events-auto', idle && 'opacity-0 focus-within:opacity-100']">
          <ViewerButton :label="t('media.close')" keys="Escape" @click="close"><XIcon /></ViewerButton>
          <div class="min-w-0 flex-1 px-2">
            <p class="truncate text-sm font-medium">{{ current.name }}</p>
            <p class="text-xs text-white/70 tabular-nums" aria-live="polite">{{ t('media.position', { n: index + 1, total: items.length }) }}</p>
          </div>
          <template v-if="image">
            <ViewerButton class="max-sm:hidden" :label="t('media.zoomOut')" keys="-" :disabled="!zoomed" @click="picture?.zoomBy(1 / 1.4)"><MinusIcon /></ViewerButton>
            <ViewerButton class="max-sm:hidden" :label="t('media.zoomIn')" keys="+" @click="picture?.zoomBy(1.4)"><PlusIcon /></ViewerButton>
          </template>
          <ViewerButton v-if="image && photos > 1" :label="playing ? t('media.stopSlides') : t('media.slides')" :pressed="playing" @click="playing = !playing"><PauseIcon v-if="playing" /><PlayIcon v-else /></ViewerButton>
          <ViewerButton class="max-sm:hidden" :label="t('media.fullscreen')" keys="F" @click="fullscreen"><MaximizeIcon /></ViewerButton>
          <ViewerButton :label="t('media.details')" keys="I" :pressed="info" @click="info = !info"><InfoIcon /></ViewerButton>
          <ViewerButton :label="t('media.download')" @click="emit('download', current)"><DownloadIcon /></ViewerButton>
          <ViewerButton class="max-sm:hidden" :label="t('media.share')" @click="emit('share', current)"><Share2Icon /></ViewerButton>
          <ViewerButton :label="toTrash ? t('files.trash.moveToTrash') : t('media.delete')" keys="Delete" @click="emit('remove', current)"><Trash2Icon /></ViewerButton>
        </div>

        <ViewerButton v-if="index > 0" round :label="t('media.previous')" keys="ArrowLeft" :class="['absolute top-1/2 left-3 -translate-y-1/2 pointer-coarse:hidden', idle && 'opacity-0 focus-visible:opacity-100']" @click="go(-1)"><ChevronLeftIcon /></ViewerButton>
        <ViewerButton v-if="index < items.length - 1" round :label="t('media.next')" keys="ArrowRight" :class="['absolute top-1/2 right-3 -translate-y-1/2 pointer-coarse:hidden', idle && 'opacity-0 focus-visible:opacity-100']" @click="go(1)"><ChevronRightIcon /></ViewerButton>
      </div>

      <aside v-if="info" class="w-72 shrink-0 overflow-y-auto border-l border-white/15 bg-neutral-950 p-5 max-sm:absolute max-sm:inset-x-0 max-sm:bottom-0 max-sm:max-h-[60dvh] max-sm:w-full max-sm:border-t max-sm:border-l-0" :aria-label="t('media.details')">
        <ViewerInfo :file="current" />
      </aside>
    </div>
  </div>
</template>
