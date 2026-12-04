<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Card } from '@/components/ui/card'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { CheckIcon } from '@lucide/vue'
import { ACCENT_COLORS, ACCENT_NAMES, THEMES, type AccentChoice, type Appearance, type Density } from '../lib/appearance'
import ThemePreview from './ThemePreview.vue'
import { useAppearance } from '../lib/theme'
import { useWallpaper } from '../lib/wallpaper'
import WallpaperPicker from './desktop/WallpaperPicker.vue'
import { Button } from '@/components/ui/button'

const { t } = useI18n()
const { appearance, setAppearance, resetAppearance } = useAppearance()

const ACCENTS: { value: AccentChoice; color?: string }[] = [
  { value: 'theme' },
  ...ACCENT_NAMES.map(value => ({ value, color: ACCENT_COLORS[value][0] })),
]

// Each group writes through the model, so a value the store rejects or normalizes is shown as stored.
const theme = computed({ get: () => appearance.value.theme, set: v => setAppearance({ theme: v }) })
const accent = computed({ get: () => appearance.value.accent, set: v => setAppearance({ accent: v }) })
const radius = computed({ get: () => appearance.value.radius, set: v => setAppearance({ radius: v }) })
const density = computed({ get: () => appearance.value.density, set: v => setAppearance({ density: v }) })

const DENSITIES: Density[] = ['compact', 'default', 'roomy']

// The groups hand back strings; an empty one is the selected item clicked again.
function pickRadius(v: unknown) {
  const r = RADII.find(x => String(x.value) === v)
  if (r) radius.value = r.value
}

const RADII: { value: Appearance['radius']; key: string }[] = [
  { value: 2, key: 'theme' },
  { value: 0, key: 'square' },
  { value: 1, key: 'slight' },
  { value: 3, key: 'round' },
  { value: 4, key: 'pill' },
]

// The wallpaper, in both layouts (the desktop's context menu changes it too).
const { backgroundStyle: wallpaperStyle, current: wallpaper } = useWallpaper()
const pickingWallpaper = ref(false)
</script>

<template>
  <div class="space-y-6">
    <!-- ── Theme ── -->
    <div class="space-y-2">
      <h4 class="text-xs font-semibold uppercase tracking-caps text-base-content/70">{{ t('appearance.theme') }}</h4>
      <Card class="gap-0 py-0 p-3">
        <div role="radiogroup" :aria-label="t('appearance.theme')" class="grid grid-cols-2 gap-3 p-1 sm:grid-cols-3 lg:grid-cols-5">
          <label v-for="name in ['auto', ...THEMES] as const" :key="name"
            class="group cursor-pointer rounded-box outline-offset-2 has-[:checked]:outline-2 has-[:checked]:outline-primary has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-primary">
            <input type="radio" name="appearance-theme" :value="name" class="sr-only" v-model="theme">
            <span class="relative block overflow-hidden rounded-box border border-base-300 transition-colors duration-(--dur-fast) group-hover:border-base-content/30">
              <span v-if="name === 'auto'" class="grid grid-cols-2" aria-hidden="true">
                <ThemePreview theme="light" />
                <ThemePreview theme="dark" />
              </span>
              <ThemePreview v-else :theme="name" aria-hidden="true" />
            </span>
            <span class="mt-1.5 flex items-center gap-1.5 px-0.5 text-sm text-base-content">
              <span class="truncate">{{ name === 'auto' ? t('appearance.auto') : t(`appearance.themes.${name}`) }}</span>
              <CheckIcon v-if="theme === name" class="size-3.5 shrink-0 text-primary" aria-hidden="true" />
            </span>
          </label>
        </div>
      </Card>
    </div>

    <!-- ── Accent color ── -->
    <div class="space-y-2">
      <h4 class="text-xs font-semibold uppercase tracking-caps text-base-content/70">{{ t('appearance.accent') }}</h4>
      <Card class="gap-0 py-0 px-4 py-3">
        <div role="radiogroup" :aria-label="t('appearance.accent')" class="flex flex-wrap gap-x-4 gap-y-2">
          <label v-for="opt in ACCENTS" :key="opt.value" class="flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="radio" name="appearance-accent" :value="opt.value"
              class="radio radio-sm" :class="{ 'radio-neutral': !opt.color }"
              :style="opt.color ? { '--input-color': opt.color } : undefined"
              v-model="accent"
            >
            {{ t(`appearance.accents.${opt.value}`) }}
          </label>
        </div>
      </Card>
    </div>

    <!-- ── Roundness ── -->
    <div class="space-y-2">
      <h4 class="text-xs font-semibold uppercase tracking-caps text-base-content/70">{{ t('appearance.roundness') }}</h4>
      <Card class="gap-0 py-0 px-4 py-3">
        <ToggleGroup type="single" variant="tabs" size="sm" class="flex-wrap" :model-value="String(radius)" :aria-label="t('appearance.roundness')"
          @update:model-value="pickRadius">
          <ToggleGroupItem v-for="r in RADII" :key="r.value" :value="String(r.value)" class="px-3">{{ t(`appearance.radii.${r.key}`) }}</ToggleGroupItem>
        </ToggleGroup>
      </Card>
    </div>

    <!-- ── Density ── -->
    <div class="space-y-2">
      <h4 class="text-xs font-semibold uppercase tracking-caps text-base-content/70">{{ t('appearance.density') }}</h4>
      <Card class="gap-0 py-0 px-4 py-3">
        <ToggleGroup type="single" variant="tabs" size="sm" class="flex-wrap" :model-value="density" :aria-label="t('appearance.density')"
          @update:model-value="v => { if (typeof v === 'string' && v) density = v as typeof density }">
          <ToggleGroupItem v-for="d in DENSITIES" :key="d" :value="d" class="px-3">{{ t(`appearance.densities.${d}`) }}</ToggleGroupItem>
        </ToggleGroup>
      </Card>
    </div>

    <!-- ── Wallpaper ── -->
    <div class="space-y-2">
      <h4 class="text-xs font-semibold uppercase tracking-caps text-base-content/70">{{ t('appearance.wallpaper') }}</h4>
      <Card class="gap-0 py-0 px-4 py-3 flex flex-row flex-wrap items-center gap-4">
        <span
          :class="['block h-14 w-24 shrink-0 rounded-field border border-base-300 bg-cover bg-center', wallpaper.kind === 'none' && 'frost-field']"
          :style="wallpaperStyle" aria-hidden="true"
        />
        <p class="min-w-0 flex-1 text-sm text-base-content/70">{{ t('appearance.wallpaperHint') }}</p>
        <Button variant="outline" size="sm" @click="pickingWallpaper = true">{{ t('appearance.changeWallpaper') }}</Button>
      </Card>
    </div>
    <WallpaperPicker v-if="pickingWallpaper" @close="pickingWallpaper = false" />

    <button type="button" class="btn btn-ghost btn-sm" @click="resetAppearance">{{ t('appearance.reset') }}</button>
  </div>
</template>
