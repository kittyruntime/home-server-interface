<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { onMounted, ref } from 'vue'
import { Button } from '@/components/ui/button'
import UserQuotaDialog from './UserQuotaDialog.vue'
import { trpc } from '../../lib/trpc'
import { applyPlanned } from '../../lib/plan'
import { useToast } from '../../lib/toast'

// Quotas per account on an ext4/XFS volume: off until turned on (the volume
// is remounted once), then each account's limit from the dialog.
const props = defineProps<{ mountPoint: string }>()
const { t } = useI18n()
const toast = useToast()
type State = Awaited<ReturnType<typeof trpc.storage.zfs.volumeQuotas.query>>
const state = ref<State | null>(null)
const open = ref(false)

async function load() {
  try { state.value = await trpc.storage.zfs.volumeQuotas.query({ mountpoint: props.mountPoint }) } catch { state.value = null }
}
onMounted(load)

async function enable() {
  try {
    await applyPlanned('volume.quota.enable', { mountpoint: props.mountPoint }, {
      title: t('storage.volumeQuota.enableTitle', { mp: props.mountPoint }), actionLabel: t('storage.volumeQuota.enable'),
      notice: t('storage.volumeQuota.enableNotice'),
    })
    toast.success(t('storage.volumeQuota.enabled', { mp: props.mountPoint }))
    await load()
  } catch (e: any) {
    if (e?.message !== '') toast.error(e?.message ?? t('ui.storage.Zfs.failed'))
  }
}
</script>

<template>
  <div v-if="state?.supported">
    <h3 class="eyebrow mb-2">{{ t('storage.volumeQuota.heading') }}</h3>
    <div class="flex flex-wrap items-center gap-3 rounded-xl border border-base-300 bg-base-100 px-4 py-3 text-sm">
      <p class="min-w-0 flex-1 text-base-content/80">
        {{ state.enabled ? t('storage.volumeQuota.on') : t('storage.volumeQuota.off') }}
        <span v-if="!state.enabled && state.tools === false" class="mt-1 block text-xs text-warning">{{ t('storage.volumeQuota.noTools') }}</span>
      </p>
      <Button v-if="state.enabled" variant="outline" size="sm" @click="open = true">{{ t('storage.userQuota.button') }}</Button>
      <Button v-else variant="outline" size="sm" :disabled="state.tools === false" @click="enable">{{ t('storage.volumeQuota.enable') }}</Button>
    </div>
    <UserQuotaDialog v-if="open" :mountpoint="mountPoint" @close="open = false; void load()" />
  </div>
</template>
