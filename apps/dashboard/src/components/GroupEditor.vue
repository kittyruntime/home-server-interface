<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { XIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import AddPicker from './ui/AddPicker.vue'
import AccessBlock from './access/AccessBlock.vue'
import AccessLead from './access/AccessLead.vue'
import AccessList from './access/AccessList.vue'
import AccessPage from './access/AccessPage.vue'
import NameField from './access/NameField.vue'
import SettingRow from './access/SettingRow.vue'
import { accessError } from './access/errors'
import { trpc } from '../lib/trpc'
import { useConfirm } from '../lib/confirm'
import { useToast } from '../lib/toast'
import { accessTarget, useAccess, type Group } from '../lib/access-store'

const props = defineProps<{ group: Group }>()
const emit = defineEmits<{ back: []; reload: [] }>()
const { t } = useI18n()
const toast = useToast()
const { confirm } = useConfirm()
const { users, setMember } = useAccess()

const members = computed(() => users.value.filter(u => props.group.members.some(m => m.userId === u.id)))
const others = computed(() => users.value.filter(u => !members.value.includes(u)))
async function member(userId: string, on: boolean) {
  try { await setMember(props.group.id, userId, on) } catch (e) { toast.error((e as Error).message) }
}

async function rename(name: string) {
  try { await trpc.group.rename.mutate({ id: props.group.id, name }) } catch (e) { throw new Error(accessError(e), { cause: e }) }
  emit('reload')
}

const busy = ref(false)
async function remove() {
  if (!await confirm(t('access.groups.deleteText', { name: props.group.name }), { title: t('access.groups.delete'), confirmLabel: t('access.delete'), danger: true })) return
  busy.value = true
  try {
    await trpc.group.delete.mutate({ id: props.group.id })
    toast.success(t('access.groups.deleted', { name: props.group.name }))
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
  <AccessPage :title="group.name" :subtitle="t('access.memberCount', members.length)" :back="t('access.groups.back')" @back="emit('back')">
    <template #lead><AccessLead kind="group" :name="group.name" /></template>

    <AccessBlock :title="t('access.groups.members')">
      <ul v-if="members.length" class="divide-y divide-base-300">
        <li v-for="u in members" :key="u.id" class="flex items-center gap-3 px-4 py-2.5">
          <button type="button" class="group flex min-w-0 flex-1 items-center gap-3 rounded-field text-left outline-none focus-visible:ring-3 focus-visible:ring-base-content/30" @click="accessTarget = { section: 'users', id: u.id }">
            <AccessLead kind="user" :name="u.username" />
            <span class="min-w-0">
              <span class="block truncate text-sm text-base-content group-hover:underline">{{ u.username }}</span>
              <span v-if="u.displayName || u.isAdmin" class="block truncate text-xs text-base-content/70">{{ u.isAdmin ? t('access.groups.adminMember') : u.displayName }}</span>
            </span>
          </button>
          <Button variant="ghost" size="icon-sm" class="shrink-0 text-base-content/70 hover:text-error" :tooltip="t('access.groups.removeMember')" :aria-label="t('access.groups.removeNamed', { name: u.username })" @click="member(u.id, false)"><XIcon aria-hidden="true" /></Button>
        </li>
      </ul>
      <p v-else class="px-4 py-4 text-sm text-base-content/70">{{ t('access.groups.empty') }}</p>
      <div v-if="others.length" class="border-t border-base-300 px-2 py-1.5">
        <AddPicker :items="others.map(u => ({ id: u.id, label: u.username, detail: u.displayName ?? undefined }))" :label="t('access.groups.addMember')" @add="id => member(id, true)">
          <template #lead="{ id }"><AccessLead kind="user" :name="others.find(u => u.id === id)?.username ?? ''" small /></template>
        </AddPicker>
      </div>
    </AccessBlock>

    <AccessBlock :title="t('access.title')" :hint="t('access.groups.accessHint')">
      <AccessList :group="group.id" />
    </AccessBlock>

    <AccessBlock :title="t('access.groups.settings')">
      <NameField :label="t('access.name')" :value="group.name" :save="rename" />
      <SettingRow class="border-t border-base-300" :title="t('access.groups.delete')" :hint="t('access.groups.deleteHint')">
        <Button variant="outline" size="sm" class="shrink-0 text-error" :disabled="busy" @click="remove">{{ t('access.delete') }}</Button>
      </SettingRow>
    </AccessBlock>
  </AccessPage>
</template>
