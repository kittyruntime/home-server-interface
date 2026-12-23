<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import HsiMark from '../ui/HsiMark.vue'
import { gradientCss } from '../../lib/wallpaper-gradients'
import { dateFormat } from '../../lib/intl-cache'
import { greetingKey, loginTone, type LoginPage } from '../../lib/login-page'

/* The sign-in page around its form: background, clock, title and message. The
   page itself and the preview in Settings draw the same scene, so it follows
   its own width (container queries), not the screen's. */
const props = defineProps<{
  page: LoginPage
  /** The image to show: the server's, or one just picked. */
  image?: string | null
  /** In place of the title and message, e.g. while a code is asked. */
  heading?: { title: string; message: string } | null
}>()

const { t, locale } = useI18n()

const now = ref(new Date())
let timer: ReturnType<typeof setTimeout> | undefined
function tick() {
  now.value = new Date()
  timer = setTimeout(tick, 60_000 - (Date.now() % 60_000) + 20)
}
onMounted(tick)
onUnmounted(() => clearTimeout(timer))
const time = computed(() => dateFormat(locale.value, { hour: 'numeric', minute: '2-digit' }).format(now.value))
const day = computed(() => dateFormat(locale.value, { weekday: 'long', day: 'numeric', month: 'long' }).format(now.value))

const bg = computed(() => props.page.background)
const gradient = computed(() => bg.value.kind === 'gradient' ? gradientCss(bg.value.id) : null)
// The image fades in once it is there; until then, and if it never comes, the
// theme's own field shows.
const shown = ref(false)
watch(() => props.image, () => { shown.value = false })
const tone = computed(() => bg.value.kind === 'image' && !shown.value ? 'theme' : loginTone(bg.value))

const title = computed(() => props.heading?.title ?? (props.page.title || t(`loginPage.greeting.${greetingKey(now.value.getHours())}`)))
const message = computed(() => props.heading?.message ?? (props.page.message || t('loginPage.subtitle')))
</script>

<template>
  <div class="@container relative isolate flex min-h-full overflow-hidden bg-base-200">
    <div class="absolute inset-0 -z-10 overflow-hidden" aria-hidden="true">
      <div v-if="bg.kind === 'color'" class="absolute inset-0" :style="{ backgroundColor: bg.value }" />
      <div v-else-if="gradient" class="scene-drift absolute -inset-[12%]" :style="{ backgroundImage: gradient }" />
      <template v-else>
        <span class="scene-light scene-light-a" /><span class="scene-light scene-light-b" /><span class="scene-light scene-light-c" />
      </template>
      <template v-if="bg.kind === 'image' && image">
        <img :src="image" alt="" :class="['scene-image absolute inset-0 size-full object-cover', shown && 'is-shown']" @load="shown = true">
        <div v-if="shown" class="absolute inset-0 bg-linear-to-b from-black/35 via-black/10 to-black/45" />
      </template>
    </div>

    <div :class="['flex min-w-0 flex-1 flex-col items-center justify-center gap-8 px-4 py-10', page.layout === 'side' && '@4xl:flex-row @4xl:items-stretch @4xl:justify-start @4xl:gap-0 @4xl:p-0']">
      <div v-if="page.clock"
        :class="['scene-clock flex flex-col items-center text-center tabular-nums',
                 tone === 'light' ? 'text-white [text-shadow:0_1px_16px_rgb(0_0_0/0.35)]' : tone === 'dark' ? 'text-neutral-900' : 'text-base-content',
                 page.layout === 'side' && '@4xl:order-2 @4xl:flex-1 @4xl:items-start @4xl:justify-end @4xl:p-12 @4xl:text-left']">
        <time class="font-sans text-6xl font-light leading-none tracking-tight @4xl:text-7xl">{{ time }}</time>
        <span class="mt-2 text-sm font-medium first-letter:uppercase @4xl:text-base">{{ day }}</span>
      </div>

      <div :class="['scene-card w-full max-w-sm', page.layout === 'side' && '@4xl:order-1 @4xl:flex @4xl:w-[27rem] @4xl:max-w-none @4xl:shrink-0 @4xl:flex-col @4xl:justify-center @4xl:bg-base-100 @4xl:px-12 @4xl:shadow-2xl']">
        <div :class="['frost frost-strong rounded-box p-7 @sm:p-8', page.layout === 'side' && 'scene-pane']">
          <div class="mb-7 flex flex-col items-center text-center">
            <HsiMark class="size-11" />
            <h1 class="mt-4 text-2xl font-semibold tracking-tight text-base-content">{{ title }}</h1>
            <p class="mt-1.5 whitespace-pre-line text-sm text-base-content/70 wrap-anywhere">{{ message }}</p>
          </div>
          <slot />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.scene-light {
  position: absolute;
  width: 90%;
  min-width: 42rem;
  aspect-ratio: 1;
  border-radius: 50%;
  animation: scene-drift 26s ease-in-out infinite alternate;
}
.scene-light-a { left: -35%; top: -45%; background: radial-gradient(closest-side, color-mix(in oklab, var(--color-secondary) 42%, transparent), transparent); }
.scene-light-b { right: -40%; top: -10%; background: radial-gradient(closest-side, color-mix(in oklab, var(--color-accent) 38%, transparent), transparent); animation-duration: 34s; animation-direction: alternate-reverse; }
.scene-light-c { left: 5%; bottom: -70%; background: radial-gradient(closest-side, color-mix(in oklab, var(--color-info) 30%, transparent), transparent); animation-duration: 41s; }
.scene-drift { background-size: cover; animation: scene-drift 32s ease-in-out infinite alternate; }
@keyframes scene-drift {
  from { transform: translate3d(-4%, -2%, 0) scale(1); }
  to { transform: translate3d(5%, 4%, 0) scale(1.08); }
}
.scene-image { opacity: 0; transform: scale(1.04); transition: opacity 600ms var(--ease-out), transform 1400ms var(--ease-out); }
.scene-image.is-shown { opacity: 1; transform: none; }

/* A phone held sideways, or its keyboard open: the form comes first. */
@media (max-height: 520px) { .scene-clock { display: none; } }

/* The side layout is the pane itself: no card on it. */
@container (min-width: 56rem) {
  .scene-pane { background: none; border-color: transparent; box-shadow: none; padding: 0; backdrop-filter: none; -webkit-backdrop-filter: none; }
}

.scene-clock, .scene-card { animation: scene-in 520ms var(--ease-out) backwards; }
.scene-card { animation-delay: 70ms; }
@keyframes scene-in { from { opacity: 0; transform: translateY(14px); } }
@media (prefers-reduced-motion: reduce) {
  .scene-light, .scene-drift, .scene-clock, .scene-card { animation: none; }
  .scene-image { transition: none; }
}
</style>
