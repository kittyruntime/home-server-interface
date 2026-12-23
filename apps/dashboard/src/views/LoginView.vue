<script setup lang="ts">
import { usePageTitle } from '../lib/page-title'
import { useI18n } from 'vue-i18n'
import { ArrowBigUpIcon, CheckIcon, CircleAlertIcon, EyeIcon, EyeOffIcon } from '@lucide/vue'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { TRPCClientError } from '@trpc/client'
import { useAuth } from '../lib/auth'
import { trpc } from '../lib/trpc'
import { LOCALES, isLocale, locale, setLocale } from '../i18n'
import { loginImageUrl, rememberLoginPage, rememberedLoginPage } from '../lib/login-page'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Spinner } from '@/components/ui/spinner'
import LoginScene from '../components/login/LoginScene.vue'

const { t } = useI18n()
usePageTitle(() => [t('login.signIn')])

const router = useRouter()
const { login, loginCode } = useAuth()

const page = ref(rememberedLoginPage())
const image = computed(() => loginImageUrl(page.value.background))

const username = ref('')
const password = ref('')
const showPassword = ref(false)
const capsLock = ref(false)
const error = ref('')
const loading = ref(false)
const done = ref(false)
// Two-step verification: the ticket the password gave, waiting for the code.
const ticket = ref('')
const otp = ref('')
const form = ref<HTMLFormElement | null>(null)

const field = (id: string) => nextTick(() => document.getElementById(id)?.focus())

// No administrator yet, or a setup the admin has not finished (#12): the
// assistant comes first.
async function setupStep(): Promise<{ required: boolean; step: string | null } | null> {
  try { return await trpc.setup.status.query() } catch { return null }
}

onMounted(async () => {
  // Not on a touch screen: the keyboard would open over the page.
  if (window.matchMedia('(pointer: fine)').matches) void field('login-username')
  void trpc.loginPage.get.query().then(p => { page.value = p; rememberLoginPage(p) }, () => {})
  const s = await setupStep()
  if (s?.required) void router.replace('/setup')
})

async function signedIn() {
  done.value = true
  const s = await setupStep()
  void router.push(s?.step ? '/setup' : '/')
}

function refuse(message: string, id: string) {
  error.value = message
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    form.value?.animate([0, -7, 6, -4, 3, 0].map(x => ({ transform: `translateX(${x}px)` })), { duration: 320, easing: 'ease-out' })
  void field(id)
}

async function handleLogin() {
  if (loading.value) return
  error.value = ''
  loading.value = true
  let refused: [string, string] | null = null
  try {
    if (ticket.value) {
      await loginCode(username.value, ticket.value, otp.value.trim())
      await signedIn()
      return
    }
    const pending = await login(username.value.trim(), password.value)
    if (pending) {
      ticket.value = pending.ticket
      password.value = ''
      return
    }
    await signedIn()
  } catch (err) {
    const code = err instanceof TRPCClientError ? err.data?.code : undefined
    const input = ticket.value ? 'login-otp' : 'login-password'
    if (code === 'TOO_MANY_REQUESTS') refused = [(err as Error).message, input]
    else if (code !== 'UNAUTHORIZED' && code !== 'BAD_REQUEST') refused = [t('login.unreachable'), input]
    else if (ticket.value && (err as Error).message !== 'Invalid code') {
      // The ticket expired or ran out of tries: back to the password.
      ticket.value = ''
      refused = [t('login.twoFactorExpired'), 'login-password']
    } else refused = [ticket.value ? t('login.invalidCode') : t('login.invalid'), input]
    otp.value = ''
  } finally {
    loading.value = false
  }
  // Once the fields are enabled again, so one can take the focus.
  if (refused) refuse(...refused)
}

// The six digits of an app are all there is to type. A recovery code is not.
watch(otp, code => { if (ticket.value && /^\d{6}$/.test(code.trim())) void handleLogin() })

// The other step is there only once the first has left.
function onStep(el: Element) {
  el.querySelector<HTMLElement>(ticket.value ? '#login-otp' : '#login-password')?.focus()
}

function backToPassword() {
  ticket.value = ''
  otp.value = ''
  error.value = ''
}

function onKey(e: KeyboardEvent) {
  capsLock.value = e.getModifierState?.('CapsLock') ?? false
}
</script>

<template>
  <LoginScene class="min-h-dvh" :page="page" :image="image" :heading="ticket ? { title: t('login.twoFactorCode'), message: t('login.twoFactorHint') } : null">
    <form ref="form" @submit.prevent="handleLogin">
      <Transition name="login-step" mode="out-in" @enter="onStep">
        <div v-if="ticket" key="code">
          <label for="login-otp" class="sr-only">{{ t('login.twoFactorCode') }}</label>
          <Input id="login-otp" v-model="otp" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="32"
            :readonly="loading || done" :aria-invalid="!!error || undefined" :aria-describedby="error ? 'login-error' : undefined"
            class="h-12 text-center font-mono text-xl tracking-[0.3em]" placeholder="123456" />
        </div>
        <div v-else key="password" class="space-y-4">
          <div>
            <label for="login-username" class="mb-1.5 block text-sm font-medium text-base-content">{{ t('login.username') }}</label>
            <Input id="login-username" v-model="username" type="text" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required
              :readonly="loading || done" class="h-11" />
          </div>
          <div>
            <label for="login-password" class="mb-1.5 block text-sm font-medium text-base-content">{{ t('login.password') }}</label>
            <div class="relative">
              <Input id="login-password" v-model="password" :type="showPassword ? 'text' : 'password'" autocomplete="current-password" required
                :readonly="loading || done" :aria-invalid="!!error || undefined" :aria-describedby="error ? 'login-error' : undefined"
                class="h-11 pr-11" @keydown="onKey" @keyup="onKey" @blur="capsLock = false" />
              <Button type="button" variant="ghost" size="icon-sm" :aria-label="showPassword ? t('login.hidePassword') : t('login.showPassword')" :aria-pressed="showPassword"
                class="absolute! right-1.5 top-1/2 -translate-y-1/2 text-base-content/70 hover:bg-transparent" @click="showPassword = !showPassword">
                <EyeIcon v-if="!showPassword" aria-hidden="true" />
                <EyeOffIcon v-else aria-hidden="true" />
              </Button>
            </div>
            <p v-if="capsLock" class="mt-1.5 flex items-center gap-1.5 text-xs text-base-content/70" role="status"><ArrowBigUpIcon class="size-3.5" aria-hidden="true" />{{ t('login.capsLock') }}</p>
          </div>
        </div>
      </Transition>

      <div v-if="error" id="login-error" role="alert" class="mt-4 flex items-start gap-2 rounded-field bg-error/10 px-3 py-2 text-sm text-error">
        <CircleAlertIcon class="mt-0.5 size-4 shrink-0" aria-hidden="true" />{{ error }}
      </div>

      <Button type="submit" :disabled="loading && !done" class="mt-6 h-11 w-full justify-center">
        <CheckIcon v-if="done" aria-hidden="true" />
        <Spinner v-else-if="loading" aria-hidden="true" />
        {{ done ? t('login.signedIn') : loading ? t('login.signingIn') : ticket ? t('login.verify') : t('login.signIn') }}
      </Button>
      <Button v-if="ticket && !done" type="button" variant="ghost" size="sm" class="mt-2 w-full justify-center" @click="backToPassword">
        {{ t('login.backToPassword') }}
      </Button>
      <div class="mt-5 flex justify-center">
        <NativeSelect :model-value="locale" :aria-label="t('profile.language')" wrapper-class="w-auto" class="select-sm select-ghost text-base-content/70"
          @update:model-value="v => { if (isLocale(v)) void setLocale(v) }">
          <NativeSelectOption v-for="l in LOCALES" :key="l.code" :value="l.code" :lang="l.code">{{ l.label }}</NativeSelectOption>
        </NativeSelect>
      </div>
    </form>
  </LoginScene>
</template>

<style scoped>
.login-step-enter-active { transition: opacity var(--dur-slow) var(--ease-out), transform var(--dur-slow) var(--ease-out); }
.login-step-leave-active { transition: opacity var(--dur-fast) ease-in, transform var(--dur-fast) ease-in; }
.login-step-enter-from { opacity: 0; transform: translateX(20px); }
.login-step-leave-to { opacity: 0; transform: translateX(-20px); }
</style>
