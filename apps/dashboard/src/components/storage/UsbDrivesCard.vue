<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { ref } from 'vue'
import { UsbIcon } from '@lucide/vue'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import BusyLabel from '../ui/BusyLabel.vue'
import { useAuth } from '../../lib/auth'
import { useToast } from '../../lib/toast'
import { trpc } from '../../lib/trpc'
import { focusFolder } from '../../lib/app-focus'
import { ejectUsb, mountUsb, usbDriveName, usbEjectable, usbPartState, type UsbDrive, type UsbPart } from '../../lib/usb'
import { fmtBytes } from './store'

// The USB drives plugged into the server: mount a filesystem in one click,
// eject a drive before unplugging it, and (admins) mount them on their own.
// Each filesystem says what can be done with it; an action HSI would refuse
// has no button.
const props = defineProps<{ drives: UsbDrive[]; automount: boolean; root: string }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const toast = useToast()
const { isAdmin } = useAuth()
const busy = ref('')

async function act(key: string, run: () => Promise<void>) {
  if (busy.value) return
  busy.value = key
  try {
    await run()
  } catch (e: unknown) {
    toast.error((e as { message?: string })?.message || t('usb.failed'))
  } finally {
    busy.value = ''
    emit('changed')
  }
}

const mount = (d: UsbDrive, p: UsbPart) => act(`mount:${p.name}`, async () => {
  const path = await mountUsb(p.name)
  toast.success(t('usb.mounted', { name: p.label || usbDriveName(d), path }))
})

const eject = (d: UsbDrive) => act(`eject:${d.name}`, async () => {
  await ejectUsb(d.name)
  toast.success(t('usb.ejected', { name: usbDriveName(d) }))
})

const setAutomount = (on: boolean) => act('automount', async () => {
  await trpc.storage.removableSettings.mutate({ automount: on })
})

const partName = (d: UsbDrive, p: UsbPart) => p.label || (d.parts.length === 1 ? usbDriveName(d) : p.name)
</script>

<template>
  <Card class="block gap-0 py-0 mb-4">
    <div class="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 px-4 py-3 border-b border-base-300">
      <div class="min-w-0 flex-1 basis-64">
        <h3 class="text-sm font-semibold text-base-content">{{ t('usb.title') }}</h3>
        <p class="text-xs text-base-content/70 mt-0.5">{{ t('usb.subtitle') }}</p>
      </div>
      <label v-if="isAdmin" class="flex max-w-72 cursor-pointer items-start gap-2.5">
        <Switch class="mt-0.5" :model-value="props.automount" :disabled="!!busy" @update:model-value="v => setAutomount(!!v)" />
        <span class="min-w-0">
          <span class="block text-xs font-medium text-base-content">{{ t('usb.automount') }}</span>
          <span class="block text-2xs text-base-content/70">{{ t('usb.automountHint') }}</span>
        </span>
      </label>
    </div>

    <p v-if="!props.drives.length" class="px-4 py-5 text-xs text-base-content/70">{{ t('usb.none') }}</p>
    <ul v-else class="divide-y divide-base-300">
      <li v-for="d in props.drives" :key="d.name" class="px-4 py-3">
        <div class="flex items-center gap-3">
          <span class="grid size-8 shrink-0 place-items-center rounded-lg bg-base-200 text-base-content/80" aria-hidden="true">
            <UsbIcon class="size-4" />
          </span>
          <div class="min-w-0 flex-1">
            <div class="truncate text-sm font-medium text-base-content">{{ usbDriveName(d) }}</div>
            <div class="flex flex-wrap gap-x-1.5 text-2xs text-base-content/70">
              <span class="whitespace-nowrap tabular-nums">{{ fmtBytes(d.size) }}</span>
              <span v-if="d.model && d.model !== usbDriveName(d)" class="whitespace-nowrap">· {{ d.model }}</span>
              <span class="whitespace-nowrap font-mono">· {{ d.path }}</span>
            </div>
          </div>
          <Button v-if="usbEjectable(d, root)" variant="outline" size="xs" :disabled="!!busy"
            :aria-label="t('usb.ejectAria', { name: usbDriveName(d) })" @click="eject(d)">
            <BusyLabel :busy="busy === `eject:${d.name}`" :busy-label="t('usb.ejecting')">{{ t('usb.eject') }}</BusyLabel>
          </Button>
        </div>

        <p v-if="!usbEjectable(d, root)" class="mt-2 @md/content:pl-11 text-2xs text-base-content/70">{{ t('usb.keptAsVolume') }}</p>
        <p v-if="!d.parts.length" class="mt-2 @md/content:pl-11 text-2xs text-base-content/70">{{ t('usb.noFs') }}</p>
        <ul v-else class="mt-2.5 space-y-2 @md/content:pl-11">
          <li v-for="p in d.parts" :key="p.name" class="flex min-h-7 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs">
            <span class="rounded-sm border border-base-300 bg-base-200 px-1.5 py-px font-mono text-2xs uppercase text-base-content/70">{{ p.fstype }}</span>
            <span class="min-w-0 truncate text-base-content">{{ partName(d, p) }}</span>
            <span class="text-2xs tabular-nums text-base-content/70">{{ fmtBytes(p.size) }}</span>
            <template v-if="usbPartState(p, root) === 'mounted'">
              <span class="order-last basis-full @xl/content:order-none @xl/content:basis-0 inline-flex min-w-0 flex-1 items-center gap-1.5 text-2xs text-base-content/70">
                <span class="size-1.5 shrink-0 rounded-full bg-success" aria-hidden="true" />
                <span class="font-mono break-all">{{ p.mountpoint }}</span>
              </span>
              <Button v-if="isAdmin" variant="ghost" size="xs" class="ml-auto" :aria-label="t('usb.openAria', { name: partName(d, p) })" @click="focusFolder(p.mountpoint)">{{ t('usb.open') }}</Button>
            </template>
            <span v-else-if="usbPartState(p, root) === 'elsewhere'" class="order-last basis-full @xl/content:order-none @xl/content:basis-0 min-w-0 flex-1 text-2xs text-base-content/70">{{ t('usb.elsewhere', { path: p.mountpoint }) }}</span>
            <span v-else-if="usbPartState(p, root) === 'unsupported'" class="order-last basis-full @xl/content:order-none @xl/content:basis-0 min-w-0 flex-1 text-2xs text-base-content/70">{{ t('usb.unsupported') }}</span>
            <span v-else-if="usbPartState(p, root) === 'no-driver'" class="order-last basis-full @xl/content:order-none @xl/content:basis-0 min-w-0 flex-1 text-2xs text-warning">{{ t('usb.noDriver') }}</span>
            <template v-else>
              <span class="order-last basis-full @xl/content:order-none @xl/content:basis-0 min-w-0 flex-1 text-2xs text-base-content/70">{{ t('usb.notMounted') }}</span>
              <Button variant="outline" size="xs" class="ml-auto" :disabled="!!busy" @click="mount(d, p)">
                <BusyLabel :busy="busy === `mount:${p.name}`" :busy-label="t('usb.mounting')">{{ t('usb.mount') }}</BusyLabel>
              </Button>
            </template>
          </li>
        </ul>
      </li>
    </ul>
  </Card>
</template>
