<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { ref, onMounted } from 'vue'
import { Card } from '@/components/ui/card'
import { Switch } from '@/components/ui/switch'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { trpc } from '../lib/trpc'
import { applyPlanned } from '../lib/plan'
import { isLocalName } from '../lib/proxy'

// Built-in reverse proxy (Caddy): serves the apps at their own names with
// certificates, and the dashboard on ports 443 and 80.

const { t } = useI18n()
const emit = defineEmits<{ changed: [enabled: boolean] }>()

type ProxyStatus = Awaited<ReturnType<typeof trpc.tls.proxyStatus.query>>

const status = ref<ProxyStatus | null>(null)
const loadError = ref('')
const actionError = ref('')
const dashboardDomain = ref('')
const acmeEmail = ref('')

async function load() {
  loadError.value = ''
  try {
    status.value = await trpc.tls.proxyStatus.query()
    dashboardDomain.value = status.value.dashboardDomain
    acmeEmail.value = status.value.acmeEmail
    emit('changed', status.value.enabled)
  } catch (e: any) {
    loadError.value = e?.message ?? t('uis.settings.ProxySection.failedToLoad')
  }
}

onMounted(load)

async function run(fn: () => Promise<unknown>) {
  actionError.value = ''
  try {
    await fn()
    await load()
  } catch (e: any) {
    if (e?.message) actionError.value = e.message
  }
}

function toggle(on: boolean) {
  return run(() => on
    ? applyPlanned('proxy.enable', {}, { title: t('uis.settings.ProxySection.turnTheProxyOn'), actionLabel: t('uis.settings.ProxySection.turnOn') })
    : applyPlanned('proxy.disable', {}, { title: t('uis.settings.ProxySection.turnTheProxyOff'), actionLabel: t('uis.settings.ProxySection.turnOff') }))
}

function saveSettings() {
  return run(() => applyPlanned('proxy.settings',
    { dashboardDomain: dashboardDomain.value.trim(), acmeEmail: acmeEmail.value.trim() },
    { title: t('uis.settings.ProxySection.saveTheProxySettings'), actionLabel: t('uis.settings.ProxySection.save') }))
}

const certificateOf = (r: { domain: string; tls: boolean; localCa: boolean }) =>
  !r.tls ? t('uis.settings.ProxySection.noneHttp')
  : r.localCa || isLocalName(r.domain) ? t('uis.settings.ProxySection.localAuthority')
  : "Let's Encrypt"
</script>

<template>
  <Card class="block gap-0 py-0 overflow-hidden p-5 mb-4">
    <div class="eyebrow mb-3">{{ $t('ui.settings.ProxySection.builtInReverseProxy') }}</div>
    <p v-if="loadError" role="alert" class="status-text text-error"><span class="status-tag">[ERR]</span> {{ loadError }}</p>

    <template v-else-if="status">
      <p v-if="!status.available" class="text-sm text-base-content/80">{{ $t('ui.settings.ProxySection.notInstalled') }}</p>

      <template v-else>
        <div class="flex items-center justify-between gap-4">
          <p class="text-sm text-base-content/80">{{ $t('ui.settings.ProxySection.servesYourAppsAtTheir') }}</p>
          <Switch :model-value="status.enabled" :aria-label="$t('ui.settings.ProxySection.builtInReverseProxy')" @update:model-value="toggle" />
        </div>
        <p v-if="status.enabled && !status.active" class="mt-3 status-text text-warning">
          <span class="status-tag">[WARN]</span> {{ $t('ui.settings.ProxySection.notRunning') }}
        </p>

        <form v-if="status.enabled" class="mt-4 space-y-3" @submit.prevent="saveSettings">
          <label class="block text-xs text-base-content/70">{{ $t('ui.settings.ProxySection.dashboardName') }}
            <Input v-model="dashboardDomain" type="text" placeholder="hsi.example.com" class="mt-1 text-sm" />
          </label>
          <label class="block text-xs text-base-content/70">{{ $t('ui.settings.ProxySection.letsEncryptEmail') }}
            <Input v-model="acmeEmail" type="email" autocomplete="email" class="mt-1 text-sm" />
            <span class="block mt-1">{{ $t('ui.settings.ProxySection.usedByLetsEncryptFor') }}</span>
          </label>
          <Button size="sm" type="submit">{{ $t('ui.settings.ProxySection.reviewChange') }}</Button>
        </form>

        <div v-if="status.enabled" class="mt-4">
          <div class="text-xs text-base-content/70 mb-2">{{ $t('ui.settings.ProxySection.apps') }}</div>
          <p v-if="!status.routes.length" class="text-sm text-base-content/70">{{ $t('ui.settings.ProxySection.noAppHasAName') }}</p>
          <ul v-else class="space-y-1 text-sm">
            <li v-for="r in status.routes" :key="r.domain" class="flex flex-wrap justify-between gap-x-4">
              <span class="text-base-content break-all">{{ r.domain }} <span class="text-base-content/70">({{ r.app }})</span></span>
              <span class="text-xs text-base-content/70">{{ certificateOf(r) }}</span>
            </li>
          </ul>
        </div>

        <p v-if="status.lastError" role="alert" class="mt-3 status-text text-error"><span class="status-tag">[ERR]</span> {{ status.lastError }}</p>
        <ul class="mt-4 space-y-1 text-xs text-base-content/70 list-disc pl-4">
          <li>{{ $t('ui.settings.ProxySection.eachNameMustPoint') }}</li>
          <li>{{ $t('ui.settings.ProxySection.forNamesReachedFrom') }}</li>
        </ul>
      </template>
      <p v-if="actionError" role="alert" class="mt-3 status-text text-error"><span class="status-tag">[ERR]</span> {{ actionError }}</p>
    </template>
  </Card>
</template>
