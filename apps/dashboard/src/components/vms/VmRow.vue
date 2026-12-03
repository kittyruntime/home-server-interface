<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { EllipsisIcon, MonitorPlayIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import BusyLabel from '../ui/BusyLabel.vue'
import { vmActions, vmNetworkLabel, type Vm, type VmAction } from '../../lib/vms'
import { fmtBytes } from '../storage/store'

// One VM: its state, what it runs on, its addresses, and the actions its
// state allows (nothing that would be refused is offered).
const props = defineProps<{ vm: Vm; busy: string }>()
const emit = defineEmits<{
  action: [action: Exclude<VmAction, 'screen'>]
  screen: []
  autostart: [on: boolean]
  internal: [on: boolean]
  remove: []
}>()
const { t } = useI18n()

const KNOWN_STATES = ['running', 'shut off', 'paused', 'crashed', 'in shutdown']
const stateLabel = computed(() => t(`vms.state.${KNOWN_STATES.includes(props.vm.state) ? props.vm.state : 'other'}`))
const dot = computed(() => ({
  'running': 'bg-success', 'crashed': 'bg-error', 'paused': 'bg-warning', 'in shutdown': 'bg-warning',
}[props.vm.state] ?? 'bg-base-content/30'))
const actions = computed(() => vmActions(props.vm))
const primary = computed(() => actions.value.filter(a => a !== 'destroy' && a !== 'reboot'))
const secondary = computed(() => actions.value.filter(a => a === 'reboot' || a === 'destroy'))
const network = computed(() => vmNetworkLabel(props.vm))
const meta = computed(() => [
  t('vms.cpus', { n: props.vm.cpus }, props.vm.cpus),
  t('vms.memory', { size: fmtBytes(props.vm.memoryMiB * 1024 * 1024) }),
  t(`vms.network.${network.value}`) + (props.vm.internal && network.value !== 'internal' ? ` ${t('vms.internalBadge')}` : ''),
  ...(props.vm.desktop ? [t('vms.desktop')] : []),
])
const busyHere = computed(() => props.busy.startsWith(`${props.vm.name}:`))

function run(a: VmAction) {
  if (a === 'screen') emit('screen')
  else emit('action', a)
}
</script>

<template>
  <li class="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3.5">
    <div class="flex min-w-0 flex-1 basis-72 items-start gap-3">
      <span class="grid size-9 shrink-0 place-items-center rounded-lg bg-base-200 text-base-content/80" aria-hidden="true">
        <MonitorPlayIcon class="size-4.5" />
      </span>
      <div class="min-w-0">
        <div class="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
          <span class="truncate text-sm font-semibold text-base-content">{{ vm.name }}</span>
          <span class="inline-flex items-center gap-1.5 text-xs text-base-content/70">
            <span class="size-1.5 rounded-full" :class="dot" aria-hidden="true" />{{ stateLabel }}
          </span>
        </div>
        <p class="mt-0.5 flex flex-wrap gap-x-1.5 text-xs text-base-content/70">
          <span v-for="(m, i) in meta" :key="i" class="whitespace-nowrap">{{ m }}<span v-if="i < meta.length - 1" aria-hidden="true"> ·</span></span>
        </p>
        <p v-if="vm.state === 'running'" class="mt-0.5 font-mono text-2xs text-base-content/70">
          <template v-if="vm.addresses.length">{{ vm.addresses.join(' · ') }}</template>
          <span v-else class="font-sans">{{ t('vms.noAddress') }}</span>
        </p>
      </div>
    </div>

    <div class="ml-auto flex shrink-0 items-center gap-1.5">
      <Button v-for="a in primary" :key="a" :variant="a === 'start' || a === 'screen' ? 'default' : 'outline'" size="sm"
        :disabled="busyHere" @click="run(a)">
        <MonitorPlayIcon v-if="a === 'screen'" aria-hidden="true" />
        <BusyLabel :busy="busy === `${vm.name}:${a}`" :busy-label="a === 'screen' ? undefined : t(`vms.busy.${a}`)">{{ t(`vms.action.${a}`) }}</BusyLabel>
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger as-child>
          <Button variant="ghost" size="icon-sm" :aria-label="t('vms.more', { name: vm.name })" :disabled="busyHere">
            <EllipsisIcon aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" class="w-64">
          <DropdownMenuItem v-for="a in secondary" :key="a" :variant="a === 'destroy' ? 'destructive' : undefined" @select="run(a)">
            {{ t(`vms.action.${a}`) }}
          </DropdownMenuItem>
          <DropdownMenuSeparator v-if="secondary.length" />
          <DropdownMenuCheckboxItem :model-value="vm.autostart" @update:model-value="v => emit('autostart', !!v)">
            {{ t('vms.autostart') }}
          </DropdownMenuCheckboxItem>
          <DropdownMenuItem @select="emit('internal', !vm.internal)">
            {{ vm.internal ? t('vms.leaveInternal') : t('vms.joinInternal') }}
          </DropdownMenuItem>
          <template v-if="vm.state === 'shut off' || vm.state === 'crashed'">
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" @select="emit('remove')">{{ t('vms.remove') }}</DropdownMenuItem>
          </template>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
    <p v-if="vm.state === 'running' && !vm.vnc" class="-mt-1.5 basis-full pl-12 text-2xs text-base-content/70">{{ t('vms.noScreen') }}</p>
  </li>
</template>
