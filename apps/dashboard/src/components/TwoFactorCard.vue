<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, onMounted, ref } from 'vue'
import { ShieldCheckIcon, ShieldIcon } from '@lucide/vue'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { trpc } from '../lib/trpc'
import { useToast } from '../lib/toast'
import { copyText } from '../lib/copy-text'

// Two-step verification of one's own sign-in: turn on (password, scan, first
// code, recovery codes shown once), new recovery codes, turn off.
const { t } = useI18n()
const toast = useToast()

type Step = 'idle' | 'password' | 'scan' | 'codes' | 'regenerate' | 'disable'
const status = ref<{ enabled: boolean; recoveryLeft: number; available: boolean } | null>(null)
const step = ref<Step>('idle')
const password = ref('')
const otp = ref('')
const error = ref('')
const busy = ref(false)
const secret = ref('')
const qr = ref('')
const codes = ref<string[]>([])

async function load() {
  status.value = await trpc.twoFactor.status.query()
}
onMounted(() => { void load() })

function reset(to: Step = 'idle') {
  step.value = to
  password.value = ''
  otp.value = ''
  error.value = ''
}

async function run(fn: () => Promise<void>) {
  error.value = ''
  busy.value = true
  try {
    await fn()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

const start = () => run(async () => {
  const r = await trpc.twoFactor.setup.mutate({ password: password.value })
  secret.value = r.secret
  const { default: QRCode } = await import('qrcode')
  qr.value = await QRCode.toString(r.uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' })
  reset('scan')
})

const confirm = () => run(async () => {
  const r = await trpc.twoFactor.confirm.mutate({ otp: otp.value })
  codes.value = r.recoveryCodes
  secret.value = ''
  qr.value = ''
  reset('codes')
  await load()
})

const regenerate = () => run(async () => {
  const r = await trpc.twoFactor.regenerateRecoveryCodes.mutate({ otp: otp.value })
  codes.value = r.recoveryCodes
  reset('codes')
  await load()
})

const disable = () => run(async () => {
  await trpc.twoFactor.disable.mutate({ password: password.value, otp: otp.value })
  reset()
  await load()
  toast.success(t('twoFactor.disabled'))
})

function codesDone() {
  codes.value = []
  reset()
  toast.success(t('twoFactor.enabled'))
}

const codesText = computed(() => codes.value.join('\n') + '\n')

async function copyCodes() {
  if (await copyText(codesText.value)) toast.success(t('twoFactor.copied'))
}

function downloadCodes() {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([codesText.value], { type: 'text/plain' }))
  a.download = 'hsi-recovery-codes.txt'
  a.click()
  URL.revokeObjectURL(a.href)
}

// The key, in groups of four to read and type.
const spacedSecret = computed(() => secret.value.replace(/(.{4})/g, '$1 ').trim())
</script>

<template>
  <div class="space-y-2">
    <h4 class="text-xs font-semibold uppercase tracking-caps text-base-content/70">{{ t('twoFactor.title') }}</h4>
    <Card class="block gap-0 px-4 py-3 space-y-3">
      <template v-if="status">
        <!-- Status and actions -->
        <div v-if="step === 'idle'" class="flex flex-wrap items-center gap-3">
          <component :is="status.enabled ? ShieldCheckIcon : ShieldIcon" :class="['size-5 shrink-0', status.enabled ? 'text-success' : 'text-base-content/60']" aria-hidden="true" />
          <div class="min-w-0 flex-1">
            <p class="text-sm text-base-content">{{ status.enabled ? t('twoFactor.on') : t('twoFactor.off') }}</p>
            <p v-if="status.enabled" class="text-xs text-base-content/70">{{ t('twoFactor.recoveryLeft', { n: status.recoveryLeft }) }}</p>
          </div>
          <template v-if="status.enabled">
            <Button variant="outline" size="sm" @click="reset('regenerate')">{{ t('twoFactor.newCodes') }}</Button>
            <Button variant="ghost" size="sm" @click="reset('disable')">{{ t('twoFactor.turnOff') }}</Button>
          </template>
          <Button v-else size="sm" :disabled="!status.available" @click="reset('password')">{{ t('twoFactor.turnOn') }}</Button>
        </div>
        <p v-if="step === 'idle' && !status.available" class="status-text text-warning"><span class="status-tag">[WARN]</span> {{ t('twoFactor.unavailable') }}</p>

        <!-- 1. The password -->
        <form v-else-if="step === 'password'" class="space-y-3" @submit.prevent="start">
          <label class="block text-xs text-base-content/70">{{ t('twoFactor.password') }}
            <Input v-model="password" type="password" autocomplete="current-password" autofocus required class="mt-1 w-full px-3 py-1.5 text-sm" />
          </label>
          <div class="flex gap-2">
            <Button size="sm" type="submit" :disabled="busy || !password">{{ t('twoFactor.continue') }}</Button>
            <Button variant="ghost" size="sm" type="button" @click="reset()">{{ t('twoFactor.cancel') }}</Button>
          </div>
        </form>

        <!-- 2. Scan, then the first code -->
        <form v-else-if="step === 'scan'" class="space-y-3" @submit.prevent="confirm">
          <p class="text-sm text-base-content/80">{{ t('twoFactor.scan') }}</p>
          <div class="flex flex-col items-start gap-3 sm:flex-row sm:items-center">
            <!-- eslint-disable-next-line vue/no-v-html -- an SVG made here by qrcode from our own otpauth URI -->
            <div class="size-44 shrink-0 rounded-md bg-white p-2 [&>svg]:size-full" role="img" :aria-label="t('twoFactor.scan')" v-html="qr" />
            <div class="min-w-0 space-y-1">
              <p class="text-xs text-base-content/70">{{ t('twoFactor.manual') }}</p>
              <code class="block select-all break-all rounded-md bg-base-200 px-2 py-1.5 font-mono text-xs">{{ spacedSecret }}</code>
            </div>
          </div>
          <label class="block text-xs text-base-content/70">{{ t('twoFactor.code') }}
            <Input v-model="otp" inputmode="numeric" autocomplete="one-time-code" maxlength="8" required class="mt-1 w-40 px-3 py-1.5 text-center font-mono text-sm tracking-widest" placeholder="123456" />
          </label>
          <div class="flex gap-2">
            <Button size="sm" type="submit" :disabled="busy || !otp">{{ t('twoFactor.confirm') }}</Button>
            <Button variant="ghost" size="sm" type="button" @click="reset()">{{ t('twoFactor.cancel') }}</Button>
          </div>
        </form>

        <!-- 3. The recovery codes, once -->
        <div v-else-if="step === 'codes'" class="space-y-3">
          <p class="text-sm font-medium text-base-content">{{ t('twoFactor.codesTitle') }}</p>
          <p class="text-xs text-base-content/70">{{ t('twoFactor.codesHint') }}</p>
          <ul class="grid grid-cols-2 gap-x-6 gap-y-1 rounded-md bg-base-200 px-3 py-2 font-mono text-sm sm:w-max">
            <li v-for="c in codes" :key="c" class="select-all">{{ c }}</li>
          </ul>
          <div class="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" @click="copyCodes">{{ t('twoFactor.copy') }}</Button>
            <Button variant="outline" size="sm" @click="downloadCodes">{{ t('twoFactor.download') }}</Button>
            <Button size="sm" @click="codesDone">{{ t('twoFactor.done') }}</Button>
          </div>
        </div>

        <!-- New recovery codes: a code first -->
        <form v-else-if="step === 'regenerate'" class="space-y-3" @submit.prevent="regenerate">
          <label class="block text-xs text-base-content/70">{{ t('twoFactor.codeOrRecovery') }}
            <Input v-model="otp" autocomplete="one-time-code" maxlength="32" autofocus required class="mt-1 w-52 px-3 py-1.5 font-mono text-sm" />
          </label>
          <div class="flex gap-2">
            <Button size="sm" type="submit" :disabled="busy || !otp">{{ t('twoFactor.newCodes') }}</Button>
            <Button variant="ghost" size="sm" type="button" @click="reset()">{{ t('twoFactor.cancel') }}</Button>
          </div>
        </form>

        <!-- Turn off: the password and a code -->
        <form v-else-if="step === 'disable'" class="space-y-3" @submit.prevent="disable">
          <div class="grid gap-2.5 sm:grid-cols-2">
            <label class="block text-xs text-base-content/70">{{ t('twoFactor.password') }}
              <Input v-model="password" type="password" autocomplete="current-password" autofocus required class="mt-1 w-full px-3 py-1.5 text-sm" />
            </label>
            <label class="block text-xs text-base-content/70">{{ t('twoFactor.codeOrRecovery') }}
              <Input v-model="otp" autocomplete="one-time-code" maxlength="32" required class="mt-1 w-full px-3 py-1.5 font-mono text-sm" />
            </label>
          </div>
          <div class="flex gap-2">
            <Button variant="destructive" size="sm" type="submit" :disabled="busy || !password || !otp">{{ t('twoFactor.turnOff') }}</Button>
            <Button variant="ghost" size="sm" type="button" @click="reset()">{{ t('twoFactor.cancel') }}</Button>
          </div>
        </form>

        <p v-if="error" role="alert" class="status-text text-error"><span class="status-tag">[ERR]</span> {{ error }}</p>
        <p v-if="step === 'idle'" class="text-2xs text-base-content/70">{{ t('twoFactor.sharingNote') }}</p>
      </template>
    </Card>
  </div>
</template>
