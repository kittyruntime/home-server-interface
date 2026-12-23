<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, useId } from 'vue'
import { useI18n } from 'vue-i18n'
import { useElementSize } from '@vueuse/core'
import { ImageIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import LoadingState from './ui/LoadingState.vue'
import ErrorState from './ui/ErrorState.vue'
import SettingRow from './access/SettingRow.vue'
import LoginScene from './login/LoginScene.vue'
import { trpc } from '../lib/trpc'
import { useToast } from '../lib/toast'
import { DEFAULT_LOGIN_PAGE, loginImageUrl, rememberLoginPage, type LoginBackground, type LoginPage } from '../lib/login-page'
import { downscaleWallpaper, toBase64 } from '../lib/wallpaper'
import { GRADIENTS, GRADIENT_IDS } from '../lib/wallpaper-gradients'

const { t } = useI18n()
const toast = useToast()
const id = useId()

const loading = ref(true)
const loadError = ref('')
const error = ref('')
const saving = ref(false)
const saved = ref<LoginPage>(DEFAULT_LOGIN_PAGE)
const page = ref<LoginPage>(DEFAULT_LOGIN_PAGE)
// An image just picked: shown here at once, sent on Save.
const picked = ref<{ file: File; url: string } | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)

const image = computed(() => page.value.background.kind !== 'image' ? null : picked.value?.url ?? loginImageUrl(page.value.background))
const changed = computed(() => JSON.stringify(page.value) !== JSON.stringify(saved.value) || (page.value.background.kind === 'image' && !!picked.value))
const original = computed(() => JSON.stringify(page.value) === JSON.stringify(DEFAULT_LOGIN_PAGE))

function show(p: LoginPage) {
  saved.value = p
  page.value = { ...p }
  dropPicked()
}
function dropPicked() {
  if (picked.value) URL.revokeObjectURL(picked.value.url)
  picked.value = null
}
onUnmounted(dropPicked)

async function load() {
  loading.value = true
  loadError.value = ''
  try { show(await trpc.loginPage.get.query()) } catch (e) { loadError.value = (e as Error).message } finally { loading.value = false }
}
onMounted(load)

const setBackground = (background: LoginBackground) => { page.value = { ...page.value, background } }

async function onFile(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  const small = await downscaleWallpaper(file)
  dropPicked()
  picked.value = { file: small, url: URL.createObjectURL(small) }
  pickImage()
}
function pickImage() {
  // The image already kept, or the one just picked; otherwise ask for one.
  if (saved.value.background.kind === 'image') setBackground(saved.value.background)
  else if (picked.value) setBackground({ kind: 'image', version: 'new' })
  else fileInput.value?.click()
}

async function save() {
  saving.value = true
  error.value = ''
  try {
    const { background, ...rest } = page.value
    const p = await trpc.loginPage.set.mutate({
      ...rest,
      background: background.kind === 'image' ? { kind: 'image' } : background,
      ...(background.kind === 'image' && picked.value ? { image: await toBase64(picked.value.file) } : {}),
    })
    show(p)
    rememberLoginPage(p)
    toast.success(t('loginPage.saved'))
  } catch (e) {
    error.value = t('loginPage.failed', { reason: (e as Error).message })
  } finally { saving.value = false }
}

// The preview is the page itself, drawn at a screen's size and scaled down.
const FRAME = { w: 1200, h: 750 }
const frame = ref<HTMLElement | null>(null)
const { width } = useElementSize(frame)

const SWATCH = 'relative aspect-[4/3] overflow-hidden rounded-field border border-base-300 outline-none transition-colors hover:border-base-content/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary'
const RING = 'ring-2 ring-primary ring-offset-2 ring-offset-base-100'
</script>

<template>
  <div>
    <h2 class="mb-1 text-lg font-semibold text-base-content max-sm:hidden">{{ t('loginPage.title') }}</h2>
    <p class="mb-6 max-w-xl text-sm text-base-content/70">{{ t('loginPage.intro') }}</p>

    <LoadingState v-if="loading" />
    <ErrorState v-else-if="loadError" :message="loadError" :retry-label="t('common.retry')" @retry="load" />

    <div v-else class="grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_24rem]">
      <div ref="frame" role="img" :aria-label="t('loginPage.preview')" class="relative w-full overflow-hidden rounded-box border border-base-300 xl:sticky xl:top-0 xl:order-2" :style="{ aspectRatio: `${FRAME.w} / ${FRAME.h}` }">
        <div inert class="absolute left-0 top-0 origin-top-left" :style="{ width: `${FRAME.w}px`, height: `${FRAME.h}px`, transform: `scale(${width / FRAME.w})` }">
          <LoginScene class="h-full" :page="page" :image="image">
            <div class="space-y-4" aria-hidden="true">
              <div v-for="label in ['login.username', 'login.password']" :key="label">
                <span class="mb-1.5 block text-sm font-medium">{{ t(label) }}</span>
                <span class="block h-11 rounded-field border border-base-300 bg-base-100" />
              </div>
              <span class="mt-6 flex h-11 items-center justify-center rounded-field bg-primary text-sm font-semibold text-primary-content">{{ t('login.signIn') }}</span>
            </div>
          </LoginScene>
        </div>
      </div>

      <form class="min-w-0 space-y-6" @submit.prevent="save">
        <div class="space-y-4">
          <div>
            <label :for="`${id}-title`" class="mb-1.5 block text-sm font-medium">{{ t('loginPage.name') }}</label>
            <Input :id="`${id}-title`" v-model="page.title" maxlength="60" :aria-describedby="`${id}-hint`" />
            <p :id="`${id}-hint`" class="mt-1 text-xs text-base-content/70">{{ t('loginPage.nameHint') }}</p>
          </div>
          <div>
            <label :for="`${id}-message`" class="mb-1.5 block text-sm font-medium">{{ t('loginPage.message') }}</label>
            <Textarea :id="`${id}-message`" v-model="page.message" maxlength="280" rows="2" :placeholder="t('loginPage.subtitle')" />
          </div>
        </div>

        <div>
          <p :id="`${id}-bg`" class="mb-2 text-sm font-medium">{{ t('loginPage.background') }}</p>
          <div role="group" :aria-labelledby="`${id}-bg`" class="grid grid-cols-4 gap-2.5 sm:grid-cols-6">
            <button type="button" :title="t('loginPage.auto')" :aria-pressed="page.background.kind === 'auto'" :class="[SWATCH, 'frost-field flex items-center justify-center p-1 text-center text-2xs font-medium leading-tight', page.background.kind === 'auto' && RING]" @click="setBackground({ kind: 'auto' })">{{ t('loginPage.auto') }}</button>
            <button v-for="g in GRADIENT_IDS" :key="g" type="button" :title="t(`ui.desktop.WallpaperPicker.gradients.${g}`)" :aria-label="t(`ui.desktop.WallpaperPicker.gradients.${g}`)"
              :aria-pressed="page.background.kind === 'gradient' && page.background.id === g" :style="{ backgroundImage: GRADIENTS[g] }"
              :class="[SWATCH, page.background.kind === 'gradient' && page.background.id === g && RING]" @click="setBackground({ kind: 'gradient', id: g })" />
            <label :title="t('loginPage.color')" :class="[SWATCH, 'cursor-pointer has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-primary', page.background.kind === 'color' && RING]"
              :style="{ background: page.background.kind === 'color' ? page.background.value : 'conic-gradient(from 90deg, #f87171, #facc15, #4ade80, #38bdf8, #a78bfa, #f87171)' }">
              <input type="color" class="absolute inset-0 size-full cursor-pointer opacity-0" :aria-label="t('loginPage.color')" :value="page.background.kind === 'color' ? page.background.value : '#1e3a5f'"
                @input="setBackground({ kind: 'color', value: ($event.target as HTMLInputElement).value })">
            </label>
            <button type="button" :title="t('loginPage.image')" :aria-label="t('loginPage.image')" :aria-pressed="page.background.kind === 'image'" :class="[SWATCH, 'flex items-center justify-center bg-base-200 bg-cover bg-center', page.background.kind === 'image' && RING]"
              :style="image ? { backgroundImage: `url(${JSON.stringify(image)})` } : undefined" @click="pickImage">
              <ImageIcon v-if="!image" class="size-5 text-base-content/70" aria-hidden="true" />
            </button>
          </div>
          <Button v-if="page.background.kind === 'image'" type="button" variant="outline" size="sm" class="mt-3" @click="fileInput?.click()"><ImageIcon />{{ t('loginPage.otherImage') }}</Button>
          <input ref="fileInput" type="file" accept="image/png,image/jpeg,image/webp" class="hidden" :aria-label="t('loginPage.chooseImage')" @change="onFile">
        </div>

        <Card class="block gap-0 divide-y divide-base-300 py-0">
          <SettingRow :title="t('loginPage.layout')" :hint="t('loginPage.sideHint')">
            <ToggleGroup type="single" variant="tabs" size="sm" class="shrink-0" :aria-label="t('loginPage.layout')" :model-value="page.layout" @update:model-value="v => { if (v === 'center' || v === 'side') page.layout = v }">
              <ToggleGroupItem value="center">{{ t('loginPage.center') }}</ToggleGroupItem>
              <ToggleGroupItem value="side">{{ t('loginPage.side') }}</ToggleGroupItem>
            </ToggleGroup>
          </SettingRow>
          <SettingRow v-model="page.clock" :title="t('loginPage.clock')" />
        </Card>

        <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
        <div class="flex flex-wrap items-center gap-2">
          <Button type="submit" :disabled="!changed || saving">{{ t('loginPage.save') }}</Button>
          <Button v-if="changed" type="button" variant="ghost" :disabled="saving" @click="show(saved)">{{ t('loginPage.discard') }}</Button>
          <Button v-if="!original" type="button" variant="ghost" class="sm:ml-auto" :disabled="saving" @click="page = { ...DEFAULT_LOGIN_PAGE }">{{ t('loginPage.reset') }}</Button>
        </div>
      </form>
    </div>
  </div>
</template>
