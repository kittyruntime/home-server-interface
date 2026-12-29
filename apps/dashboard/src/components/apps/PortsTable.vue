<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { Checkbox } from '@/components/ui/checkbox'
import { ref, watch, onUnmounted } from 'vue'
import RowEditor from '../ui/RowEditor.vue'
import { trpc } from '../../lib/trpc'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { isLocalName } from '../../lib/proxy'

const { t } = useI18n()

export interface PortMapping {
  hostIp?:       string
  hostPort:      number
  containerPort: number
  protocol:      'tcp' | 'udp'
  domain?:       string
  tls?:          boolean
  publicPort?:   number
  localCa?:      boolean
}

// proxyOn: the built-in reverse proxy serves the ports that have a domain.
const props = defineProps<{ modelValue: PortMapping[]; appName?: string; proxyOn?: boolean }>()
defineEmits<{ 'update:modelValue': [v: PortMapping[]] }>()

// Non-blocking "port already in use" warnings, keyed by row index.
const warnings = ref<Record<number, string>>({})
let timer: ReturnType<typeof setTimeout> | undefined

watch(
  () => props.modelValue.map(p => `${p.hostPort}/${p.protocol}`).join(','),
  () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(runChecks, 400)
  },
)

onUnmounted(() => { if (timer) clearTimeout(timer) })

async function runChecks() {
  const next: Record<number, string> = {}
  await Promise.all(props.modelValue.map(async (p, i) => {
    if (!p.hostPort || p.hostPort < 1 || p.hostPort > 65535) return
    try {
      const r = await trpc.container.app.checkPort.query({
        port: p.hostPort, protocol: p.protocol, excludeName: props.appName,
      })
      if (r.inUse) next[i] = t('texts.portIsAlreadyUsedBy', { p0: p.hostPort, p1: r.by })
    } catch { /* best-effort, ignore */ }
  }))
  warnings.value = next
}
</script>

<template>
  <RowEditor
    :model-value="modelValue"
    @update:model-value="$emit('update:modelValue', $event)"
    :empty-text="t('ui.apps.PortsTable.noPortMappings')"
    add-label="Add port"
    :new-item="(): PortMapping => ({ hostPort: 0, containerPort: 0, protocol: 'tcp' })"
  >
    <template #row="{ item, update }">
      <!-- Set in the compose file only: shown so that the port is not taken for open on every address. -->
      <span v-if="item.hostIp" class="font-mono text-xs text-base-content/70 break-all">{{ item.hostIp }}:</span>
      <Input
        type="number" :aria-label="t('texts.hostPort')" :placeholder="t('ui.apps.PortsTable.host')" min="1" max="65535"
        :model-value="item.hostPort"
        @input="update({ hostPort: +($event.target as HTMLInputElement).value })"
        class="w-20 sm:w-24 px-2 py-1.5 text-sm"
      />
      <span class="text-base-content/70 text-sm">:</span>
      <Input
        type="number" :aria-label="t('texts.containerPort')" :placeholder="t('ui.apps.PortsTable.container')" min="1" max="65535"
        :model-value="item.containerPort"
        @input="update({ containerPort: +($event.target as HTMLInputElement).value })"
        class="w-20 sm:w-24 px-2 py-1.5 text-sm"
      />
      <NativeSelect wrapper-class="w-auto"
        :model-value="item.protocol" :aria-label="t('texts.protocol')"
        @change="update({ protocol: ($event.target as HTMLSelectElement).value as 'tcp' | 'udp' })"
        class="px-2 py-1.5 text-sm"
      >
        <NativeSelectOption value="tcp">TCP</NativeSelectOption>
        <NativeSelectOption value="udp">UDP</NativeSelectOption>
      </NativeSelect>
    </template>

    <template #extra="{ item, index, update }">
      <!-- Conflict warning (non-blocking) -->
      <p v-if="warnings[index]" class="text-xs text-warning pl-1">{{ warnings[index] }}</p>

      <!-- Optional access binding: where this port is reached publicly. -->
      <div class="flex items-center gap-2 flex-wrap pl-1">
        <span class="text-2xs uppercase tracking-caps text-base-content/70 w-14 shrink-0">{{ t('ui.apps.PortsTable.access') }}</span>
        <Input
          type="text" :aria-label="t('texts.publicDomain')" :placeholder="t('ui.apps.PortsTable.domainOptionalEGApp')"
          :model-value="item.domain ?? ''"
          @input="update({ domain: ($event.target as HTMLInputElement).value || undefined })"
          class="flex-1 min-w-[12rem] px-2 py-1 text-xs"
        />
        <label class="inline-flex items-center gap-1 text-xs text-base-content/80 cursor-pointer select-none">
          <Checkbox :model-value="!!item.tls" @update:model-value="update({ tls: $event === true })" />
          HTTPS
        </label>
        <Input
          type="number" :aria-label="t('texts.publicPort')" placeholder="443" min="1" max="65535"
          :model-value="item.publicPort ?? ''"
          @input="update({ publicPort: ($event.target as HTMLInputElement).value ? +($event.target as HTMLInputElement).value : undefined })"
          class="w-20 px-2 py-1 text-xs"
        />
        <label v-if="proxyOn && item.domain && item.tls && !isLocalName(item.domain)" class="inline-flex items-center gap-1 text-xs text-base-content/80 cursor-pointer select-none">
          <Checkbox :model-value="!!item.localCa" @update:model-value="update({ localCa: $event === true || undefined })" />
          {{ t('ui.apps.PortsTable.useTheLocalAuthority') }}
        </label>
      </div>
      <p v-if="proxyOn && item.domain && item.protocol === 'tcp'" class="text-xs text-base-content/70 pl-1">{{ t('ui.apps.PortsTable.servedByTheProxy') }}</p>
    </template>
  </RowEditor>
</template>
