<script setup lang="ts">
import PageHeader from './ui/PageHeader.vue'
import SearchInput from './ui/SearchInput.vue'
import { ChevronRightIcon } from '@lucide/vue'
import { FIRST_ROWS, interfaceUp, matchInterface, splitInterfaces } from '../lib/network-list'
import { useI18n } from 'vue-i18n'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { trpc } from '../lib/trpc'
import { applyPlanned } from '../lib/plan'
import { useToast } from '../lib/toast'
import LoadingState from './ui/LoadingState.vue'
import ErrorState from './ui/ErrorState.vue'

const { t } = useI18n()

// The worker explains in English why the network cannot be changed: the
// known reasons are shown translated, anything else as sent.
function unavailableText(msg: string): string {
  const container = /^HSI runs in a container \((.+)\)/.exec(msg)
  if (container) return t('ui.settings.NetworkSection.inContainer', { kind: container[1] })
  if (msg.startsWith('NetworkManager is not running')) return t('ui.settings.NetworkSection.noNetworkManager')
  if (msg.startsWith('NetworkManager did not list')) return t('ui.settings.NetworkSection.noInterfacesListed')
  return msg
}

type Status = Awaited<ReturnType<typeof trpc.network.status.query>>
type Iface = Status['interfaces'][number]

const toast = useToast()
const loading = ref(true)
const error = ref('')
const status = ref<Status | null>(null)

async function load() {
  loading.value = true
  error.value = ''
  try {
    status.value = await trpc.network.status.query()
  } catch (e: any) {
    error.value = e?.message ?? t('uis.settings.NetworkSection.failedToReadTheNetwork')
  } finally {
    loading.value = false
  }
}

// ── The list ─────────────────────────────────────────────────────────────────
const editing = ref<string | null>(null)
const query = ref('')
const showIdle = ref(false)
const groups = computed(() => {
  const { used, idle } = splitInterfaces((status.value?.interfaces ?? []).filter(i => matchInterface(i, query.value)))
  return [{ id: 'used', list: used }, { id: 'idle', list: idle }].filter(g => g.list.length)
})
// With one or two in use, everything is said at once.
const inUse = computed(() => (status.value?.interfaces ?? []).filter(interfaceUp).length)
const toggled = ref<Record<string, boolean>>({})
const isOpen = (i: Iface) => editing.value === i.device || (toggled.value[i.device] ?? (interfaceUp(i) && inUse.value <= 2))
function toggle(i: Iface) {
  toggled.value = { ...toggled.value, [i.device]: !isOpen(i) }
  if (editing.value === i.device) editing.value = null
}
const STATES = ['connected', 'connecting', 'disconnected', 'unavailable', 'unmanaged']
const stateText = (state: string) => {
  const known = STATES.find(x => state.startsWith(x))
  return known ? t(`networkList.state.${known}`) : state
}

// ── Editing one interface ────────────────────────────────────────────────────
const form = ref({ method: 'auto' as 'auto' | 'manual', address: '', gateway: '', dns: '' })
const formError = ref('')

function edit(i: Iface) {
  editing.value = i.device
  formError.value = ''
  form.value = {
    method: i.method === 'manual' ? 'manual' : 'auto',
    address: i.configuredAddresses[0] ?? i.addresses[0] ?? '',
    gateway: i.configuredGateway ?? i.gateway ?? '',
    dns: (i.configuredDns.length ? i.configuredDns : []).join(', '),
  }
}

const dnsList = computed(() => form.value.dns.split(/[\s,]+/).filter(Boolean))

/** The page is served from this interface's current address. */
function servedFrom(i: Iface) {
  return i.addresses.some(a => a.split('/')[0] === location.hostname)
}

// The address the dashboard will be at after the change, when it moves.
function newAddress(i: Iface) {
  if (form.value.method !== 'manual' || !servedFrom(i)) return null
  const next = form.value.address.split('/')[0]
  return next && next !== location.hostname ? next : null
}

function newUrl(host: string) {
  return `${location.protocol}//${host}${location.port ? `:${location.port}` : ''}/?app=settings`
}

// ── After a change: keep it, or let NetworkManager put the old one back ─────
const pending = ref<{ checkpoint: string; expiresAt: number } | null>(null)
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | undefined
const secondsLeft = computed(() => pending.value ? Math.max(0, Math.round(pending.value.expiresAt - now.value / 1000)) : 0)

async function apply(i: Iface) {
  formError.value = ''
  const moving = newAddress(i)
  try {
    const reply = await applyPlanned('network.ipv4', {
      device: i.device,
      method: form.value.method,
      ...(form.value.method === 'manual' ? { address: form.value.address.trim(), ...(form.value.gateway.trim() ? { gateway: form.value.gateway.trim() } : {}) } : {}),
      dns: dnsList.value,
    }, {
      title: t('uis.settings.NetworkSection.changeTheNetworkOf', { p0: i.device }),
      actionLabel: t('uis.settings.NetworkSection.apply'),
      notice: moving
        ? `The dashboard moves to ${moving}. Open ${newUrl(moving)} and keep the change there within ${status.value?.confirmSeconds ?? 120} seconds, or the previous settings come back by themselves.`
        : `Keep the change within ${status.value?.confirmSeconds ?? 120} seconds once it is applied, or the previous settings come back by themselves.`,
    })
    editing.value = null
    if (typeof reply.checkpoint === 'string') {
      pending.value = { checkpoint: reply.checkpoint, expiresAt: Number(reply.expiresAt) || Date.now() / 1000 + 120 }
    }
    await load()
  } catch (e) {
    if (e instanceof Error && e.message) formError.value = e.message
  }
}

async function keep(checkpoint: string) {
  try {
    await trpc.network.confirm.mutate({ checkpoint })
    toast.success(t('uis.settings.NetworkSection.networkSettingsKept'))
  } catch (e: any) {
    toast.error(e?.message ?? t('uis.settings.NetworkSection.theChangeCouldNotBe'))
  }
  pending.value = null
  await load()
}

async function undo(checkpoint: string) {
  try {
    await trpc.network.rollback.mutate({ checkpoint })
    toast.success(t('uis.settings.NetworkSection.previousNetworkSettingsRestored'))
  } catch (e: any) {
    toast.error(e?.message ?? t('uis.settings.NetworkSection.theChangeCouldNotBe2'))
  }
  pending.value = null
  await load()
}

// A change made from another address, or before a reload, still waiting.
const waiting = computed(() => {
  const list = status.value?.pending ?? []
  return pending.value ? list.filter(c => c !== pending.value!.checkpoint) : list
})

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
    <PageHeader :title="t('ui.settings.NetworkSection.network')" :hint="t('ui.settings.NetworkSection.howThisServerGetsIts')" />

    <LoadingState v-if="loading && !status" />
    <ErrorState v-else-if="error" :message="error" :retry-label="t('ui.settings.NetworkSection.retry')" @retry="load" />

    <div v-else-if="status" class="space-y-4 max-w-2xl">
      <Alert v-if="status.unavailable" variant="info" role="status">
        <AlertDescription class="text-base-content/80">{{ unavailableText(status.unavailable) }}</AlertDescription>
      </Alert>

      <!-- The change just applied from this page -->
      <Alert v-if="pending" variant="warning" role="status" class="block space-y-2">
        <p class="font-medium">{{ t('ui.settings.NetworkSection.keepTheNewNetworkSettings') }}</p>
        <p class="text-base-content/80">{{ t('uip.settings.NetworkSection.ifYouCanReadThis', { p0: secondsLeft }) }}</p>
        <div class="flex gap-2">
          <Button size="sm" @click="keep(pending.checkpoint)">{{ t('ui.settings.NetworkSection.keep') }}</Button>
          <Button size="sm" variant="outline" @click="undo(pending.checkpoint)">{{ t('ui.settings.NetworkSection.undoNow') }}</Button>
        </div>
      </Alert>

      <!-- A change applied elsewhere (the old address), still waiting -->
      <Alert v-for="c in waiting" :key="c" variant="warning" role="status" class="block space-y-2">
        <p class="font-medium">{{ t('ui.settings.NetworkSection.aNetworkChangeIsWaiting') }}</p>
        <p class="text-base-content/80">{{ t('ui.settings.NetworkSection.itWasAppliedAMoment') }}</p>
        <div class="flex gap-2">
          <Button size="sm" @click="keep(c)">{{ t('ui.settings.NetworkSection.keep') }}</Button>
          <Button size="sm" variant="outline" @click="undo(c)">{{ t('ui.settings.NetworkSection.undoNow') }}</Button>
        </div>
      </Alert>

      <SearchInput v-if="status.interfaces.length > FIRST_ROWS" v-model="query" :placeholder="t('networkList.search')" :aria-label="t('networkList.search')" />

      <template v-for="g in groups" :key="g.id">
        <Button v-if="g.id === 'idle' && !query" variant="ghost" size="sm" class="-ml-2" :aria-expanded="showIdle" @click="showIdle = !showIdle">
          <ChevronRightIcon class="size-4 transition-transform" :class="showIdle && 'rotate-90'" aria-hidden="true" />{{ t('networkList.idle', { n: g.list.length }, g.list.length) }}
        </Button>
        <!-- One line an interface; the rest opens under it. -->
        <Card v-if="g.id === 'used' || showIdle || query" class="block gap-0 divide-y divide-base-300 overflow-hidden py-0">
          <div v-for="i in g.list" :key="i.device">
            <button type="button" class="flex w-full items-center gap-3 px-4 py-3 text-left outline-none hover:bg-base-200/50 focus-visible:bg-base-200/60" :aria-expanded="isOpen(i)" @click="toggle(i)">
              <span class="size-2 shrink-0 rounded-full" :class="interfaceUp(i) ? 'bg-success' : 'bg-base-content/30'" aria-hidden="true" />
              <span class="min-w-0 flex-1">
                <span class="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span class="truncate font-mono text-sm font-medium text-base-content">{{ i.device }}</span>
                  <Badge v-if="servedFrom(i)" variant="secondary">{{ t('networkList.inUse') }}</Badge>
                </span>
                <span class="block truncate font-mono text-xs text-base-content/70">{{ i.addresses.join(', ') || stateText(i.state) }}</span>
              </span>
              <span v-if="i.method" class="shrink-0 text-xs text-base-content/60">{{ i.method === 'manual' ? t('ui.settings.NetworkSection.manual') : 'DHCP' }}</span>
              <ChevronRightIcon class="size-4 shrink-0 text-base-content/50 transition-transform" :class="isOpen(i) && 'rotate-90'" aria-hidden="true" />
            </button>
            <div v-if="isOpen(i)" class="px-4 pb-4 pl-9">
              <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
                <dt class="text-base-content/70">{{ t('ui.settings.NetworkSection.gateway') }}</dt>
                <dd class="font-mono text-base-content/80">{{ i.gateway || '-' }}</dd>
                <dt class="text-base-content/70">DNS</dt>
                <dd class="font-mono text-base-content/80">{{ i.dns.join(', ') || '-' }}</dd>
                <template v-if="i.connection">
                  <dt class="text-base-content/70">{{ t('networkList.connection') }}</dt>
                  <dd class="text-base-content/80">{{ i.connection }} · {{ i.type }}</dd>
                </template>
              </dl>
              <p v-if="!i.managed" class="mt-2 text-xs text-base-content/70">{{ t('ui.settings.NetworkSection.networkmanagerDoesNotManageThis') }}</p>
              <Button v-else-if="editing !== i.device && !status.unavailable" variant="outline" size="sm" class="mt-3" @click="edit(i)">{{ t('ui.settings.NetworkSection.change') }}</Button>
              <form v-if="editing === i.device" class="mt-4 space-y-3 border-t border-base-300 pt-4" @submit.prevent="apply(i)">
                <ToggleGroup type="single" variant="tabs" size="sm" :model-value="form.method" :aria-label="t('ui.settings.NetworkSection.addressing')"
                  @update:model-value="v => { if (v === 'auto' || v === 'manual') form.method = v }">
                  <ToggleGroupItem value="auto">DHCP</ToggleGroupItem>
                  <ToggleGroupItem value="manual">{{ t('ui.settings.NetworkSection.manual') }}</ToggleGroupItem>
                </ToggleGroup>
                <div v-if="form.method === 'manual'" class="grid gap-3 sm:grid-cols-2">
                  <div class="space-y-1">
                    <Label :for="`addr-${i.device}`" class="text-xs">{{ t('ui.settings.NetworkSection.addressWithPrefix') }}</Label>
                    <Input :id="`addr-${i.device}`" v-model="form.address" placeholder="192.168.1.20/24" class="font-mono" required />
                  </div>
                  <div class="space-y-1">
                    <Label :for="`gw-${i.device}`" class="text-xs">{{ t('ui.settings.NetworkSection.gateway') }}</Label>
                    <Input :id="`gw-${i.device}`" v-model="form.gateway" placeholder="192.168.1.1" class="font-mono" />
                  </div>
                </div>
                <div class="space-y-1">
                  <Label :for="`dns-${i.device}`" class="text-xs">{{ t('uip.settings.NetworkSection.dnsServers', { p0: form.method === 'auto' ? ` ${t('networkList.fromDhcp')}` : '' }) }}</Label>
                  <Input :id="`dns-${i.device}`" v-model="form.dns" placeholder="1.1.1.1, 9.9.9.9" class="font-mono" />
                </div>
                <Alert v-if="newAddress(i)" variant="warning" role="note" class="block text-xs">
                  {{ t('ui.settings.NetworkSection.theDashboardWillMoveTo') }} <span>{{ newAddress(i) }}</span>{{ t('ui.settings.NetworkSection.open') }}
                  <span>{{ newUrl(newAddress(i)!) }}</span> {{ t('ui.settings.NetworkSection.andKeepTheChangeThere') }}
                </Alert>
                <p v-if="formError" role="alert" class="status-text text-error"><span class="status-tag">[ERR]</span> {{ formError }}</p>
                <div class="flex gap-2">
                  <Button type="submit" size="sm">{{ t('ui.settings.NetworkSection.review') }}</Button>
                  <Button type="button" variant="ghost" size="sm" @click="editing = null">{{ t('ui.settings.NetworkSection.cancel') }}</Button>
                </div>
              </form>
            </div>
          </div>
        </Card>
      </template>
      <p v-if="query && !groups.length" class="py-6 text-center text-sm text-base-content/70">{{ t('networkList.noMatch', { q: query }) }}</p>

      <p v-if="!status.unavailable && !status.interfaces.length" class="text-sm text-base-content/70">{{ t('ui.settings.NetworkSection.noNetworkInterfaceFound') }}</p>
    </div>
  </div>
</template>
