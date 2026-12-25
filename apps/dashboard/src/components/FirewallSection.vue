<script setup lang="ts">
import PageHeader from './ui/PageHeader.vue'
import { useI18n } from 'vue-i18n'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { trpc } from '../lib/trpc'
import { applyPlanned } from '../lib/plan'
import { randomId } from '../lib/uuid'
import { useToast } from '../lib/toast'
import LoadingState from './ui/LoadingState.vue'
import ErrorState from './ui/ErrorState.vue'

// The firewall: incoming connections are refused unless a rule lets them in.
// HSI and SSH always get in (from anywhere or the private networks); apps'
// ports are reachable from anywhere or the private networks. New rules are
// kept only once confirmed here: otherwise the previous ones come back.
const { t } = useI18n()
const toast = useToast()

type Status = Awaited<ReturnType<typeof trpc.network.firewall.query>>
type Config = Status['config']
type Rule = Config['rules'][number] & { scope: 'any' | 'lan' | 'list'; list: string }

const status = ref<Status | null>(null)
const loading = ref(true)
const error = ref('')
const draft = ref<{ enabled: boolean; hsiFrom: 'any' | 'lan'; sshFrom: 'any' | 'lan'; appsFrom: 'any' | 'lan'; blockApps: boolean; rules: Rule[] } | null>(null)
const saved = ref('')

function toDraft(c: Config) {
  return {
    enabled: c.enabled, hsiFrom: c.hsiFrom, sshFrom: c.sshFrom, appsFrom: c.appsFrom, blockApps: !!c.blockApps,
    rules: c.rules.map(r => ({ ...r, scope: (r.from === 'any' || r.from === 'lan' ? r.from : 'list') as Rule['scope'], list: r.from === 'any' || r.from === 'lan' ? '' : r.from })),
  }
}
function toConfig() {
  const d = draft.value!
  return {
    enabled: d.enabled, hsiFrom: d.hsiFrom, sshFrom: d.sshFrom, appsFrom: d.appsFrom, blockApps: d.blockApps,
    rules: d.rules.map(r => ({ id: r.id, name: r.name.trim(), proto: r.proto, ports: r.ports.trim(), from: r.scope === 'list' ? r.list.trim() : r.scope })),
  }
}

async function load() {
  loading.value = true
  error.value = ''
  try {
    status.value = await trpc.network.firewall.query()
    draft.value = toDraft(status.value.config)
    saved.value = JSON.stringify(toConfig())
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally { loading.value = false }
}

const dirty = computed(() => !!draft.value && JSON.stringify(toConfig()) !== saved.value)
const invalid = computed(() => !!draft.value?.rules.some(r => !r.name.trim() || !/^[0-9]{1,5}(-[0-9]{1,5})?(\s*,\s*[0-9]{1,5}(-[0-9]{1,5})?)*$/.test(r.ports.trim()) || (r.scope === 'list' && !r.list.trim())))

function addRule(s?: Status['suggestions'][number]) {
  draft.value!.rules.push({ id: randomId().slice(0, 8), name: s ? t(`firewall.service.${s.key}`) : '', proto: s?.proto ?? 'tcp', ports: s?.ports ?? '', from: 'lan', scope: 'lan', list: '' })
}
// Services installed here that no rule names yet.
const offers = computed(() => (status.value?.suggestions ?? []).filter(s => !draft.value?.rules.some(r => r.name === t(`firewall.service.${s.key}`))))

// ── After applying: keep, or let the previous rules come back ───────────────
const pending = ref<{ token: string; expiresAt: number } | null>(null)
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | undefined
const secondsLeft = computed(() => pending.value ? Math.max(0, Math.round(pending.value.expiresAt - now.value / 1000)) : 0)

async function apply() {
  try {
    const reply = await applyPlanned('firewall.apply', toConfig(), {
      title: draft.value!.enabled ? t('firewall.applyTitle') : t('firewall.offTitle'),
      actionLabel: t('firewall.apply'),
      notice: draft.value!.enabled ? t('firewall.applyNotice', { n: status.value?.confirmSeconds ?? 120 }) : undefined,
    })
    if (typeof reply.token === 'string') pending.value = { token: reply.token, expiresAt: Number(reply.expiresAt) }
    else toast.success(t('firewall.turnedOff'))
    await load()
  } catch (e: any) {
    if (e?.message !== '') toast.error(e?.message ?? t('firewall.failed'))
  }
}

async function decide(keep: boolean) {
  const p = pending.value ?? status.value?.pending
  if (!p) return
  try {
    if (keep) await trpc.network.firewallConfirm.mutate({ token: p.token })
    else await trpc.network.firewallRollback.mutate({ token: p.token })
    toast.success(keep ? t('firewall.kept') : t('firewall.undone'))
  } catch (e: any) {
    toast.error(e?.message ?? t('firewall.failed'))
  }
  pending.value = null
  await load()
}

onMounted(() => {
  void load()
  timer = setInterval(() => {
    now.value = Date.now()
    if (pending.value && secondsLeft.value === 0) { pending.value = null; void load() }
  }, 1000)
})
onUnmounted(() => clearInterval(timer))
</script>

<template>
  <div>
    <PageHeader :title="t('firewall.heading')" :hint="t('firewall.subtitle')" />

    <LoadingState v-if="loading && !status" />
    <ErrorState v-else-if="error" :message="error" :retry-label="t('firewall.retry')" @retry="load" />

    <div v-else-if="status && draft" class="space-y-4 max-w-2xl">
      <Alert v-if="!status.available" variant="info" role="status">
        <AlertDescription class="text-base-content/80">{{ t('firewall.noNft') }}</AlertDescription>
      </Alert>
      <Alert v-else-if="status.conflict" variant="warning" role="status">
        <AlertDescription class="text-base-content/80">{{ t('firewall.conflict', { tool: status.conflict }) }}</AlertDescription>
      </Alert>

      <Alert v-if="pending || status.pending" variant="warning" role="status" class="block space-y-2">
        <p class="font-medium">{{ t('firewall.keepHeading') }}</p>
        <p class="text-base-content/80">{{ pending ? t('firewall.keepText', { n: secondsLeft }) : t('firewall.keepElsewhere') }}</p>
        <div class="flex gap-2">
          <Button size="sm" @click="decide(true)">{{ t('firewall.keep') }}</Button>
          <Button size="sm" variant="outline" @click="decide(false)">{{ t('firewall.undo') }}</Button>
        </div>
      </Alert>

      <Card class="block gap-0 py-0 p-4">
        <label class="flex items-center gap-3 text-sm font-medium">
          <input v-model="draft.enabled" type="checkbox" class="toggle toggle-sm" :disabled="!status.available || (!!status.conflict && !draft.enabled)">
          {{ draft.enabled ? t('firewall.on') : t('firewall.off') }}
          <span v-if="status.active !== status.config.enabled" class="text-xs font-normal text-warning">{{ t('firewall.notLoaded') }}</span>
        </label>
        <p class="mt-1 text-xs text-base-content/70">{{ t('firewall.onHint') }}</p>
      </Card>

      <template v-if="draft.enabled">
        <Card class="block gap-0 py-0 p-4 space-y-3">
          <h3 class="text-sm font-semibold text-base-content">{{ t('firewall.always') }}</h3>
          <div v-for="row in [
            { key: 'hsiFrom', label: t('firewall.hsi', { ports: status.hsiPorts.join(', ') }) },
            ...(status.sshPorts.length ? [{ key: 'sshFrom', label: t('firewall.ssh', { ports: status.sshPorts.join(', ') }) }] : []),
            { key: 'appsFrom', label: t('firewall.apps') },
          ] as Array<{ key: 'hsiFrom' | 'sshFrom' | 'appsFrom'; label: string }>" :key="row.key" class="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span class="text-base-content/80">{{ row.label }}</span>
            <NativeSelect v-model="draft[row.key]" class="w-56" :aria-label="row.label">
              <NativeSelectOption value="any">{{ t('firewall.from.any') }}</NativeSelectOption>
              <NativeSelectOption value="lan">{{ t('firewall.from.lan') }}</NativeSelectOption>
            </NativeSelect>
          </div>
          <label class="flex items-center justify-between gap-3 text-sm">
            <span>
              <span class="block text-base-content/80">{{ t('firewall.localApps') }}</span>
              <span class="block text-xs text-base-content/70">{{ t('firewall.localAppsHint') }}</span>
            </span>
            <input class="toggle toggle-sm" type="checkbox" :checked="!draft.blockApps" @change="draft.blockApps = !($event.target as HTMLInputElement).checked">
          </label>
          <p class="text-xs text-base-content/70">{{ t('firewall.lanHint', { ranges: status.lan.join(', ') }) }}</p>
        </Card>

        <Card class="block gap-0 py-0 p-4">
          <h3 class="text-sm font-semibold text-base-content">{{ t('firewall.rules') }}</h3>
          <p class="mt-0.5 text-xs text-base-content/70">{{ t('firewall.rulesHint') }}</p>
          <p v-if="!draft.rules.length" class="mt-3 text-sm text-base-content/70">{{ t('firewall.noRules') }}</p>
          <div v-for="(r, i) in draft.rules" :key="r.id" class="mt-3 grid gap-2 rounded-field border border-base-300 p-3 sm:grid-cols-[1fr_6rem_8rem]">
            <Input v-model="r.name" :placeholder="t('firewall.name')" :aria-label="t('firewall.name')" maxlength="60" />
            <NativeSelect v-model="r.proto" :aria-label="t('firewall.proto')">
              <NativeSelectOption value="tcp">TCP</NativeSelectOption>
              <NativeSelectOption value="udp">UDP</NativeSelectOption>
              <NativeSelectOption value="both">TCP + UDP</NativeSelectOption>
            </NativeSelect>
            <Input v-model="r.ports" class="font-mono" placeholder="445, 137-139" :aria-label="t('firewall.ports')" />
            <div class="flex flex-wrap items-center gap-2 sm:col-span-3">
              <NativeSelect v-model="r.scope" class="w-56" :aria-label="t('firewall.fromLabel')">
                <NativeSelectOption value="any">{{ t('firewall.from.any') }}</NativeSelectOption>
                <NativeSelectOption value="lan">{{ t('firewall.from.lan') }}</NativeSelectOption>
                <NativeSelectOption value="list">{{ t('firewall.from.list') }}</NativeSelectOption>
              </NativeSelect>
              <Input v-if="r.scope === 'list'" v-model="r.list" class="min-w-0 flex-1 font-mono" placeholder="192.168.1.0/24, 10.0.0.5" :aria-label="t('firewall.from.list')" />
              <Button variant="ghost" size="xs" class="ml-auto text-error" @click="draft.rules.splice(i, 1)">{{ t('firewall.remove') }}</Button>
            </div>
          </div>
          <div class="mt-3 flex flex-wrap gap-2">
            <Button v-for="s in offers" :key="s.key" variant="outline" size="xs" @click="addRule(s)">{{ t('firewall.addService', { name: t(`firewall.service.${s.key}`) }) }}</Button>
            <Button variant="outline" size="xs" @click="addRule()">{{ t('firewall.add') }}</Button>
          </div>
        </Card>
      </template>

      <div v-if="dirty" class="flex gap-2">
        <Button :disabled="invalid || !status.available" @click="apply">{{ t('firewall.review') }}</Button>
        <Button variant="ghost" @click="draft = toDraft(status.config)">{{ t('firewall.cancel') }}</Button>
      </div>
    </div>
  </div>
</template>
