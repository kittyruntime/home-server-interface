<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { ref } from 'vue'
import { Button } from '@/components/ui/button'
import UnlockDialog from './UnlockDialog.vue'
import { applyPlanned } from '../../lib/plan'
import { useToast } from '../../lib/toast'

// An encrypted volume (LUKS2): locked or not, its key kept here or not, and
// the actions on it.
const props = defineProps<{ entry: { mountPoint: string; open: boolean; mounted: boolean; keyKept: boolean } }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const toast = useToast()
const unlocking = ref(false)

async function run(op: 'volume.lock' | 'volume.forgetKey') {
  const mp = props.entry.mountPoint
  try {
    await applyPlanned(op, { mountpoint: mp }, op === 'volume.lock'
      ? { title: t('storage.crypt.lockTitle', { name: mp }), actionLabel: t('storage.crypt.lock'), notice: t('storage.crypt.lockNotice') }
      : { title: t('storage.crypt.forgetTitle', { name: mp }), actionLabel: t('storage.crypt.forget'), notice: t('storage.crypt.forgetNotice') })
    if (op === 'volume.lock') toast.success(t('storage.crypt.locked', { name: mp }))
    emit('changed')
  } catch (e: any) {
    if (e?.message !== '') toast.error(e?.message ?? t('ui.storage.Zfs.failed'))
  }
}
</script>

<template>
  <div>
    <h3 class="eyebrow mb-2">{{ t('storage.luks.heading') }}</h3>
    <div class="flex flex-wrap items-center gap-3 rounded-xl border px-4 py-3 text-sm"
      :class="entry.open && entry.mounted ? 'border-base-300 bg-base-100' : 'border-warning/40 bg-warning/5'">
      <p class="min-w-0 flex-1 text-base-content/80">
        {{ entry.open && entry.mounted ? t('storage.luks.open') : t('storage.luks.locked') }}
        <span class="mt-0.5 block text-xs text-base-content/70">{{ entry.keyKept ? t('storage.crypt.keptHint') : t('storage.luks.notKept') }}</span>
      </p>
      <Button v-if="!entry.open || !entry.mounted" size="sm" @click="unlocking = true">{{ t('storage.crypt.unlock') }}</Button>
      <Button v-else variant="outline" size="sm" @click="run('volume.lock')">{{ t('storage.crypt.lock') }}</Button>
      <Button v-if="entry.keyKept" variant="ghost" size="sm" @click="run('volume.forgetKey')">{{ t('storage.crypt.forget') }}</Button>
    </div>
    <UnlockDialog v-if="unlocking" :name="entry.mountPoint" :mountpoint="entry.mountPoint" :kept="entry.keyKept"
      @close="unlocking = false" @done="unlocking = false; emit('changed')" />
  </div>
</template>
