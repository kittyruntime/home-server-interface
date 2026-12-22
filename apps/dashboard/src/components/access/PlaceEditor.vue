<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import PlaceIconPicker from '../PlaceIconPicker.vue'
import PlaceTrashSettings from '../PlaceTrashSettings.vue'
import AccessBlock from './AccessBlock.vue'
import AccessList from './AccessList.vue'
import AccessPage from './AccessPage.vue'
import NameField from './NameField.vue'
import PlaceUsage from './PlaceUsage.vue'
import SettingRow from './SettingRow.vue'
import { trpc } from '../../lib/trpc'
import { useConfirm } from '../../lib/confirm'
import { useToast } from '../../lib/toast'
import { useAccess, type Place } from '../../lib/access-store'

const props = defineProps<{ place: Place; usage?: { total: number; free: number; mountPoint?: string } }>()
const emit = defineEmits<{ back: []; reload: [] }>()
const { t } = useI18n()
const toast = useToast()
const { confirm } = useConfirm()
const { admins } = useAccess()
const adminNames = computed(() => admins.value.map(u => u.username).join(', '))

async function rename(name: string) {
  await trpc.place.rename.mutate({ id: props.place.id, name })
  emit('reload')
}
async function setIcon(icon: string | null) {
  try { await trpc.place.setIcon.mutate({ id: props.place.id, icon }) } catch (e) { toast.error((e as Error).message) }
  emit('reload')
}

const busy = ref(false)
async function remove() {
  if (!await confirm(t('access.places.deleteText', { name: props.place.name, path: props.place.path }), { title: t('access.places.delete'), confirmLabel: t('access.places.deleteConfirm'), danger: true })) return
  busy.value = true
  try {
    await trpc.place.delete.mutate({ id: props.place.id })
    toast.success(t('access.places.deleted', { name: props.place.name }))
    emit('back')
  } catch (e) {
    toast.error((e as Error).message)
  } finally {
    emit('reload')
    busy.value = false
  }
}
</script>

<template>
  <AccessPage :title="place.name" :subtitle="place.path" mono :back="t('access.places.back')" @back="emit('back')">
    <template #lead><PlaceIconPicker :icon="place.icon" :name="place.name" @change="setIcon" /></template>

    <AccessBlock :title="t('access.places.who')" :hint="t('access.places.whoHint', { names: adminNames })">
      <AccessList :place="place.id" />
    </AccessBlock>

    <AccessBlock :title="t('access.places.settings')">
      <NameField :label="t('access.name')" :value="place.name" :maxlength="100" :save="rename" />
      <SettingRow v-if="usage" class="border-t border-base-300" :title="t('access.places.disk')">
        <template #hint><span v-if="usage.mountPoint" class="font-mono">{{ usage.mountPoint }}</span></template>
        <PlaceUsage :usage="usage" long />
      </SettingRow>
      <div class="border-t border-base-300"><PlaceTrashSettings :place="place" @changed="emit('reload')" /></div>
      <SettingRow class="border-t border-base-300" :title="t('access.places.delete')" :hint="t('access.places.deleteHint')">
        <Button variant="outline" size="sm" class="shrink-0 text-error" :disabled="busy" @click="remove">{{ t('access.places.deleteConfirm') }}</Button>
      </SettingRow>
    </AccessBlock>
  </AccessPage>
</template>
