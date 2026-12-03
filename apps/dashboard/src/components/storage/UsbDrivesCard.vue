<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { ref } from 'vue'
import { UsbIcon } from '@lucide/vue'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { useAuth } from '../../lib/auth'
import { useToast } from '../../lib/toast'
import { trpc } from '../../lib/trpc'
import { ejectUsb, mountUsb, usbDriveName, type UsbDrive } from '../../lib/usb'
import { fmtBytes } from './store'

// The USB drives plugged into the server: mount a filesystem in one click,
// eject a drive before unplugging it, and (admins) mount them on their own.
const props = defineProps<{ drives: UsbDrive[]; automount: boolean }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const toast = useToast()
const { isAdmin } = useAuth()
const busy = ref('')

async function act(key: string, run: () => Promise<void>) {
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

const mount = (part: UsbDrive['parts'][number]) => act(part.name, async () => {
  const path = await mountUsb(part.name)
  toast.success(t('usb.mounted', { name: part.label || part.name, path }))
})

const eject = (d: UsbDrive) => act(d.name, async () => {
  await ejectUsb(d.name)
  toast.success(t('usb.ejected', { name: usbDriveName(d) }))
})

const setAutomount = (on: boolean) => act('automount', async () => {
  await trpc.storage.removableSettings.mutate({ automount: on })
})
</script>

<template>
  <Card class="block gap-0 py-0 mb-4">
    <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 border-b border-base-300">
      <div class="min-w-0">
        <h3 class="text-sm font-semibold text-base-content">{{ t('usb.title') }}</h3>
        <p class="text-xs text-base-content/70 mt-0.5">{{ t('usb.subtitle') }}</p>
      </div>
      <label v-if="isAdmin" class="flex items-center gap-2 text-xs text-base-content/80 cursor-pointer">
        <Switch :model-value="props.automount" :disabled="busy === 'automount'" @update:model-value="v => setAutomount(!!v)" />
        <span>{{ t('usb.automount') }}</span>
      </label>
    </div>
    <p v-if="!props.drives.length" class="px-4 py-4 text-xs text-base-content/70">{{ t('usb.none') }}</p>
    <ul v-else class="divide-y divide-base-300">
      <li v-for="d in props.drives" :key="d.name" class="px-4 py-3">
        <div class="flex items-center gap-3">
          <UsbIcon class="size-4 shrink-0 text-info" aria-hidden="true" />
          <div class="min-w-0 flex-1">
            <div class="text-sm font-medium text-base-content truncate">{{ usbDriveName(d) }}</div>
            <div class="text-2xs text-base-content/70 font-mono">{{ d.path }} · {{ fmtBytes(d.size) }}<span v-if="d.model"> · {{ d.model }}</span></div>
          </div>
          <Button variant="outline" size="xs" :disabled="!!busy" :aria-label="t('usb.ejectAria', { name: usbDriveName(d) })" @click="eject(d)">
            {{ t('usb.eject') }}
          </Button>
        </div>
        <p v-if="!d.parts.length" class="mt-1.5 pl-7 text-2xs text-base-content/70">{{ t('usb.noFs') }}</p>
        <ul v-else class="mt-1.5 pl-7 space-y-1">
          <li v-for="p in d.parts" :key="p.name" class="flex items-center gap-2 text-2xs">
            <span class="font-mono px-1.5 py-0.5 rounded-sm bg-base-200 text-base-content/70 uppercase border border-base-300">{{ p.fstype }}</span>
            <span class="text-base-content/80 truncate">{{ p.label || p.name }}</span>
            <span class="flex-1 min-w-0 font-mono text-base-content/70 truncate">
              {{ p.mountpoint ? t('usb.mountedOn', { path: p.mountpoint }) : t('usb.notMounted') }}
            </span>
            <Button v-if="!p.mountpoint" variant="outline" size="xs" :disabled="!!busy" @click="mount(p)">{{ t('usb.mount') }}</Button>
          </li>
        </ul>
      </li>
    </ul>
  </Card>
</template>
