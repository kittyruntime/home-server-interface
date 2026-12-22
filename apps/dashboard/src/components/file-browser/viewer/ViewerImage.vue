<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import LoadingSpinner from '../../ui/LoadingSpinner.vue'
import { needsRendering } from '../../../lib/file-category'
import { previewUrl } from '../../../lib/file-url'
import { useThumb } from '../../../lib/thumbs'
import { FIT, fitted, settle, zoomAt, type View } from '../../../lib/pan-zoom'

// One picture: its small thumbnail at once, a screen-sized one right after,
// and the file itself when it is light, moves, or is zoomed into.
const props = defineProps<{ file: { path: string; name: string; size: number | null; mtime?: string } }>()
const emit = defineEmits<{ swipe: [direction: 1 | -1]; tap: []; zoomed: [on: boolean] }>()
const { t } = useI18n()

const LIGHT = 1_500_000
const { thumb: small } = useThumb(() => props.file, () => 512)
const { thumb: large, loading } = useThumb(() => props.file, () => 2048)
const original = ref<string | null>(null)
const originalReady = ref(false)
const failed = ref(false)
const natural = ref({ width: 0, height: 0 })
const screen = ref({ width: 0, height: 0 })
const view = ref<View>({ ...FIT })
const moving = ref(false)
const frame = ref<HTMLElement | null>(null)

const canShowOriginal = computed(() => !needsRendering(props.file.name))
const wantsOriginal = computed(() => canShowOriginal.value && (
  (props.file.size ?? 0) < LIGHT || /\.gif$/i.test(props.file.name) || view.value.scale > 1 || (!loading.value && !large.value?.url)))
watch(wantsOriginal, async want => {
  if (!want || original.value) return
  const path = props.file.path
  try {
    const url = await previewUrl(path)
    if (path === props.file.path) original.value = url
  } catch { failed.value = !large.value?.url }
}, { immediate: true })

const source = computed(() => originalReady.value ? original.value : large.value?.url ?? small.value?.url ?? null)
const nothing = computed(() => failed.value || (!canShowOriginal.value && !loading.value && !large.value?.url))
const box = computed(() => fitted(natural.value, screen.value))

function onLoad(e: Event) {
  const img = e.target as HTMLImageElement
  // A thumbnail as large as they come only tells the proportions: the picture
  // is larger, and fills the screen as the original would.
  const grow = !originalReady.value && Math.max(img.naturalWidth, img.naturalHeight) >= 510 ? 8 : 1
  if (img.naturalWidth * grow > natural.value.width) natural.value = { width: img.naturalWidth * grow, height: img.naturalHeight * grow }
}
function onOriginal(e: Event) {
  const img = e.target as HTMLImageElement
  natural.value = { width: img.naturalWidth, height: img.naturalHeight }
  originalReady.value = true
}

function apply(v: View) {
  const was = view.value.scale > 1
  view.value = v
  if (was !== v.scale > 1) emit('zoomed', v.scale > 1)
}
const center = (x: number, y: number) => { const r = frame.value!.getBoundingClientRect(); return [x - r.left - r.width / 2, y - r.top - r.height / 2] as const }
function zoomTo(scale: number, x?: number, y?: number) {
  const [px, py] = x === undefined || y === undefined ? [0, 0] : center(x, y)
  apply(zoomAt(view.value, scale, px, py, box.value, screen.value))
}
defineExpose({ zoomBy: (k: number) => zoomTo(view.value.scale * k), fit: () => apply({ ...FIT }) })

function onWheel(e: WheelEvent) {
  zoomTo(view.value.scale * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), e.clientX, e.clientY)
}

// One finger or the mouse moves a zoomed picture, or turns the page of a
// fitted one; two fingers zoom.
const pointers = new Map<number, { x: number; y: number }>()
let start = { x: 0, y: 0, at: 0, view: { ...FIT }, spread: 0, pinched: false }
let lastTap = 0
const spread = () => { const [a, b] = [...pointers.values()]; return Math.hypot(a!.x - b!.x, a!.y - b!.y) }
function onDown(e: PointerEvent) {
  if (e.button !== 0) return
  frame.value?.setPointerCapture(e.pointerId)
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
  if (pointers.size === 1) start = { x: e.clientX, y: e.clientY, at: e.timeStamp, view: { ...view.value }, spread: 0, pinched: false }
  if (pointers.size === 2) start = { ...start, view: { ...view.value }, spread: spread(), pinched: true }
  moving.value = true
}
function onMove(e: PointerEvent) {
  if (!pointers.has(e.pointerId)) return
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()]
    const [px, py] = center((a!.x + b!.x) / 2, (a!.y + b!.y) / 2)
    apply(zoomAt(start.view, start.view.scale * spread() / start.spread, px, py, box.value, screen.value))
  } else if (!start.pinched && view.value.scale > 1) {
    apply(settle({ scale: view.value.scale, x: start.view.x + e.clientX - start.x, y: start.view.y + e.clientY - start.y }, box.value, screen.value))
  }
}
function onUp(e: PointerEvent) {
  if (!pointers.delete(e.pointerId)) return
  if (pointers.size) return
  moving.value = false
  if (start.pinched || e.type === 'pointercancel') return
  const dx = e.clientX - start.x, dy = e.clientY - start.y
  if (view.value.scale === 1 && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) return emit('swipe', dx < 0 ? 1 : -1)
  if (Math.hypot(dx, dy) > 8 || e.timeStamp - start.at > 400) return
  if (e.timeStamp - lastTap < 300) {
    lastTap = 0
    if (view.value.scale > 1) apply({ ...FIT })
    else zoomTo(2.5, e.clientX, e.clientY)
  } else {
    lastTap = e.timeStamp
    if (e.pointerType !== 'mouse') emit('tap')
  }
}

let observer: ResizeObserver | null = null
onMounted(() => {
  observer = new ResizeObserver(() => {
    if (!frame.value) return
    screen.value = { width: frame.value.clientWidth, height: frame.value.clientHeight }
    apply(settle(view.value, box.value, screen.value))
  })
  if (frame.value) observer.observe(frame.value)
})
onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
  <div
    ref="frame" :class="['relative flex size-full touch-none items-center justify-center overflow-hidden select-none', view.scale > 1 ? (moving ? 'cursor-grabbing' : 'cursor-grab') : '']"
    @wheel.prevent="onWheel" @pointerdown="onDown" @pointermove="onMove" @pointerup="onUp" @pointercancel="onUp"
  >
    <p v-if="nothing" class="px-6 text-center text-sm text-white/80">{{ t('media.noPicture') }}</p>
    <img
      v-else-if="source" :src="source" :alt="file.name" draggable="false" class="max-w-none"
      :style="{ width: `${box.width}px`, height: `${box.height}px`, transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`, transition: moving ? 'none' : 'transform 150ms ease-out' }"
      @load="onLoad"
    >
    <!-- Loads out of sight, then takes over without a flash. -->
    <img v-if="original && !originalReady" :src="original" alt="" class="invisible absolute size-px" @load="onOriginal" @error="original = null; failed = !large?.url">
    <LoadingSpinner v-if="!nothing && !source" class="text-3xl text-white/80" />
  </div>
</template>
