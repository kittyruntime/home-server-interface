<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { EllipsisIcon, MonitorPlayIcon, NetworkIcon, PlayIcon, PowerIcon, RefreshCwIcon, SquareIcon, SquarePenIcon, Trash2Icon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import Tip from '../ui/Tip.vue'
import LoadingSpinner from '../ui/LoadingSpinner.vue'
import AppTile from '../store/AppTile.vue'
import UsageMeters from '../ui/UsageMeters.vue'
import { vmMeters } from '../../lib/usage'
import { vmActions, vmIsOff, vmNetworkLabel, vmPending, type Vm, type VmAction, type VmUse } from '../../lib/vms'
import { fmtBytes } from '../storage/store'

// One VM, laid out as a container of the Apps app: its tile, its name, a
// technical line, its state, one action for that state and the rest in the
// menu (only what the state allows).
const props = defineProps<{ vm: Vm; use?: VmUse; busy: string }>()
const emit = defineEmits<{
  action: [action: Exclude<VmAction, 'screen'>]
  screen: []
  autostart: [on: boolean]
  internal: [on: boolean]
  edit: []
  remove: []
}>()
const { t } = useI18n()

const KNOWN = ['running', 'shut off', 'paused', 'crashed', 'in shutdown']
const state = computed(() => ({
  label: t(`vms.state.${KNOWN.includes(props.vm.state) ? props.vm.state : 'other'}`),
  dot: ({ 'running': 'bg-success', 'crashed': 'bg-error', 'paused': 'bg-warning', 'in shutdown': 'bg-warning animate-pulse' } as Record<string, string>)[props.vm.state] ?? 'bg-base-content/70',
  text: ({ 'running': 'text-success', 'crashed': 'text-error', 'paused': 'text-warning', 'in shutdown': 'text-warning' } as Record<string, string>)[props.vm.state] ?? 'text-base-content/70',
}))
const actions = computed(() => vmActions(props.vm))
const can = (a: VmAction) => actions.value.includes(a)
// The one action shown: what the state calls for first.
const primary = computed<VmAction | null>(() => (['start', 'screen', 'shutdown', 'destroy'] as const).find(can) ?? null)
const network = computed(() => vmNetworkLabel(props.vm))
const line = computed(() => [
  t('vms.cpus', { n: props.vm.cpus }, props.vm.cpus),
  fmtBytes(props.vm.memoryMiB * 1024 * 1024),
  t(`vms.network.${network.value}`) + (props.vm.internal && network.value !== 'internal' ? ` ${t('vms.internalBadge')}` : ''),
  ...(props.vm.state === 'running' ? props.vm.addresses : []),
].join(' · '))
const busyAction = computed(() => props.busy.startsWith(`${props.vm.name}:`) ? props.busy.slice(props.vm.name.length + 1) : '')
const off = computed(() => vmIsOff(props.vm))
const meters = computed(() => vmMeters(props.vm, props.use))
const pending = computed(() => vmPending(props.vm))

function run(a: VmAction) {
  if (a === 'screen') emit('screen')
  else emit('action', a)
}
</script>

<template>
  <li class="row relative flex items-center gap-3.5 px-4 py-3">
    <AppTile glyph="server" :name="vm.name" />

    <div class="min-w-0 flex-1">
      <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <button type="button" class="truncate rounded-field text-left font-mono text-sm font-medium text-base-content outline-none hover:underline focus-visible:underline disabled:no-underline pointer-coarse:-my-3 pointer-coarse:py-3"
          :disabled="!!busyAction" :aria-label="t('vmEdit.title', { name: vm.name })" @click="emit('edit')">{{ vm.name }}</button>
        <span v-if="vm.desktop" class="badge badge-sm badge-soft max-w-full truncate">{{ t('vms.desktop') }}</span>
        <span v-if="vm.autostart" class="badge badge-sm badge-soft max-w-full truncate">{{ t('vms.autostartBadge') }}</span>
        <Tip v-if="pending" :text="t('vmEdit.pendingHint', { cpus: vm.nextCpus, memory: fmtBytes(vm.nextMemoryMiB * 1024 * 1024) })"><span class="badge badge-sm badge-soft badge-warning h-auto min-h-5 max-w-full text-left" tabindex="0">{{ t('vmEdit.pending') }}</span></Tip>
      </div>
      <p class="mt-0.5 truncate font-mono text-2xs text-base-content/60" :title="line">{{ line }}</p>
      <UsageMeters inline :meters="meters" :columns="['cpu', 'memory', 'disk']" />
      <p v-if="busyAction && busyAction !== 'screen'" role="status" class="mt-1 inline-flex items-center gap-1.5 text-xs text-info">
        <LoadingSpinner />{{ t(`vms.busy.${busyAction}`) }}
      </p>
      <p v-else-if="vm.state === 'running' && !vm.vnc" class="mt-1 text-2xs text-base-content/60">{{ t('vms.noScreen') }}</p>
    </div>

    <UsageMeters :meters="meters" :columns="['cpu', 'memory', 'disk']" />

    <span class="hidden w-28 shrink-0 items-center gap-1.5 text-xs sm:inline-flex" :class="state.text">
      <span :class="['size-1.5 shrink-0 rounded-full', state.dot]" />{{ state.label }}
    </span>

    <div class="flex shrink-0 items-center gap-1">
      <div class="flex justify-end sm:min-w-28">
        <Button v-if="primary" variant="secondary" size="sm" class="min-w-20" :disabled="!!busyAction" @click="run(primary)">
          {{ t(`vms.action.${primary}`) }}
        </Button>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger as-child>
          <Button variant="ghost" size="icon-sm" class="touch-target text-base-content/70" :aria-label="t('vms.more', { name: vm.name })" :disabled="!!busyAction">
            <EllipsisIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" class="min-w-[220px]">
          <DropdownMenuItem :disabled="!can('start')" @select="run('start')"><PlayIcon />{{ t('vms.action.start') }}</DropdownMenuItem>
          <DropdownMenuItem :disabled="!can('shutdown')" @select="run('shutdown')"><SquareIcon />{{ t('vms.action.shutdown') }}</DropdownMenuItem>
          <DropdownMenuItem :disabled="!can('reboot')" @select="run('reboot')"><RefreshCwIcon />{{ t('vms.action.reboot') }}</DropdownMenuItem>
          <DropdownMenuItem :disabled="!can('destroy')" @select="run('destroy')"><PowerIcon />{{ t('vms.action.destroy') }}</DropdownMenuItem>
          <DropdownMenuItem :disabled="!can('screen')" @select="run('screen')"><MonitorPlayIcon />{{ t('vms.action.screen') }}</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem @select="emit('edit')"><SquarePenIcon />{{ t('vmEdit.edit') }}</DropdownMenuItem>
          <DropdownMenuCheckboxItem :model-value="vm.autostart" @update:model-value="v => emit('autostart', !!v)">{{ t('vms.autostart') }}</DropdownMenuCheckboxItem>
          <DropdownMenuItem @select="emit('internal', !vm.internal)"><NetworkIcon />{{ vm.internal ? t('vms.leaveInternal') : t('vms.joinInternal') }}</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" :disabled="!off" @select="emit('remove')"><Trash2Icon />{{ t('vms.remove') }}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  </li>
</template>

<style scoped>
/* Hairlines between rows, from the text edge as in the list of apps. */
.row + .row::before {
  content: '';
  position: absolute;
  top: 0;
  right: 0;
  left: 4.625rem;
  border-top: 1px solid color-mix(in oklab, var(--color-base-content) 10%, transparent);
}
</style>
