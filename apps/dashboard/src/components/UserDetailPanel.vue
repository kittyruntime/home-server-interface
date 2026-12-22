<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { TriangleAlertIcon, XIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import AddPicker from './ui/AddPicker.vue'
import AccessBlock from './access/AccessBlock.vue'
import AccessLead from './access/AccessLead.vue'
import AccessList from './access/AccessList.vue'
import AccessPage from './access/AccessPage.vue'
import NameField from './access/NameField.vue'
import ResetPasswordDialog from './access/ResetPasswordDialog.vue'
import RoleBadges from './access/RoleBadges.vue'
import SettingRow from './access/SettingRow.vue'
import { trpc } from '../lib/trpc'
import { useAuth } from '../lib/auth'
import { useConfirm } from '../lib/confirm'
import { useToast } from '../lib/toast'
import { formatDay } from '../lib/format-date'
import { applyPlanned } from '../lib/plan'
import { accessTarget, useAccess, type AccessUser } from '../lib/access-store'

const props = defineProps<{ user: AccessUser }>()
const emit = defineEmits<{ back: []; reload: [] }>()
const { t } = useI18n()
const toast = useToast()
const { confirm } = useConfirm()
const { currentUserId, isAdmin } = useAuth()
const { groups, setMember } = useAccess()

const isSelf = computed(() => props.user.id === currentUserId.value)
const name = computed(() => props.user.displayName || props.user.username)
const busy = ref(false)

/** Runs one change at a time, then reads the account again. */
async function change(run: () => Promise<unknown>) {
  if (busy.value) return
  busy.value = true
  try { await run() } catch (e) { toast.error((e as Error).message) } finally {
    emit('reload')
    busy.value = false
  }
}

// ── Profile and role ────────────────────────────────────────────────────────
async function saveName(displayName: string) {
  await trpc.user.update.mutate({ userId: props.user.id, displayName: displayName || null })
  emit('reload')
}
async function setAdmin(on: boolean) {
  if (on && !await confirm(t('access.user.makeAdminText', { name: name.value }), { title: t('access.user.makeAdmin'), confirmLabel: t('access.user.makeAdminConfirm') })) return
  await change(() => trpc.user.update.mutate({ userId: props.user.id, isAdmin: on }))
}
const setManager = (on: boolean) => change(() => trpc.user.update.mutate({ userId: props.user.id, isUserManager: on }))
const setStorage = (on: boolean) => change(() => trpc.user.setCapability.mutate({ userId: props.user.id, capability: 'storage', granted: on }))

// ── Groups ──────────────────────────────────────────────────────────────────
const mine = computed(() => groups.value.filter(g => g.members.some(m => m.userId === props.user.id)))
const otherGroups = computed(() => groups.value.filter(g => !mine.value.includes(g)))
async function member(groupId: string, on: boolean) {
  try { await setMember(groupId, props.user.id, on) } catch (e) { toast.error((e as Error).message) }
}

// ── Accounts on the server ──────────────────────────────────────────────────
type Identity = Awaited<ReturnType<typeof trpc.user.identityStatus.query>>[number]
const identity = ref<Identity | null>(null)
const identityError = ref('')
async function loadIdentity() {
  if (!isAdmin.value) return
  try {
    identity.value = (await trpc.user.identityStatus.query()).find(s => s.userId === props.user.id) ?? null
    identityError.value = ''
  } catch (e) {
    identityError.value = (e as Error).message
  }
}
const issue = computed(() => {
  const i = identity.value
  if (!i) return null
  if (!i.linuxExists) return 'linux'
  if (props.user.sambaEnabled !== i.sambaExists) return props.user.sambaEnabled ? 'pending' : 'left'
  return null
})
const setNetwork = (on: boolean) => change(async () => {
  await trpc.user.setSambaEnabled.mutate({ userId: props.user.id, sambaEnabled: on })
  await loadIdentity()
})

// ── Two-step verification: turned off for someone who lost their phone ──────
const twoFactor = ref(false)
async function resetTwoFactor() {
  if (!await confirm(t('twoFactor.resetConfirm', { name: name.value }), { title: t('twoFactor.reset'), confirmLabel: t('twoFactor.turnOff'), danger: true })) return
  await change(async () => {
    await trpc.twoFactor.reset.mutate({ userId: props.user.id })
    twoFactor.value = false
    toast.success(t('twoFactor.resetDone', { name: name.value }))
  })
}

onMounted(() => {
  void loadIdentity()
  trpc.twoFactor.enabledUsers.query().then(ids => { twoFactor.value = ids.includes(props.user.id) }, () => { /* not shown */ })
})

const resetting = ref(false)

async function remove() {
  busy.value = true
  try {
    await applyPlanned('user.delete', { userId: props.user.id }, {
      domain: 'users', title: t('access.user.deleteNamed', { name: props.user.username }), actionLabel: t('access.user.delete'), danger: true,
    })
    toast.success(t('access.user.deleted', { name: props.user.username }))
    emit('back')
    emit('reload')
  } catch (e) {
    if ((e as Error).message) toast.error((e as Error).message) // empty: cancelled in the review
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AccessPage :title="user.username" :subtitle="user.displayName ?? undefined" :back="t('access.users.back')" @back="emit('back')">
    <template #lead><AccessLead kind="user" :name="user.username" /></template>
    <template #badges><RoleBadges :user="user" /></template>

    <AccessBlock :title="t('access.user.profile')">
      <NameField :label="t('access.users.displayName')" :value="user.displayName ?? ''" :placeholder="user.username" optional :save="saveName" />
    </AccessBlock>

    <template v-if="isAdmin">
      <AccessBlock :title="t('access.groups.title')" :hint="t('access.user.groupsHint')">
        <ul v-if="mine.length" class="divide-y divide-base-300">
          <li v-for="g in mine" :key="g.id" class="flex items-center gap-3 px-4 py-2.5">
            <button type="button" class="group flex min-w-0 flex-1 items-center gap-3 rounded-field text-left outline-none focus-visible:ring-3 focus-visible:ring-base-content/30" @click="accessTarget = { section: 'groups', id: g.id }">
              <AccessLead kind="group" :name="g.name" />
              <span class="truncate text-sm text-base-content group-hover:underline">{{ g.name }}</span>
            </button>
            <Button variant="ghost" size="icon-sm" class="shrink-0 text-base-content/70 hover:text-error" :tooltip="t('access.user.leave')" :aria-label="t('access.user.leaveNamed', { name: g.name })" @click="member(g.id, false)"><XIcon aria-hidden="true" /></Button>
          </li>
        </ul>
        <p v-else class="px-4 py-4 text-sm text-base-content/70">{{ groups.length ? t('access.user.noGroup') : t('access.user.noGroupAtAll') }}</p>
        <div v-if="otherGroups.length" class="border-t border-base-300 px-2 py-1.5">
          <AddPicker :items="otherGroups.map(g => ({ id: g.id, label: g.name, detail: t('access.memberCount', g.members.length) }))" :label="t('access.user.join')" @add="id => member(id, true)">
            <template #lead><AccessLead kind="group" name="" small /></template>
          </AddPicker>
        </div>
      </AccessBlock>

      <AccessBlock :title="t('access.title')" :hint="user.isAdmin ? undefined : t('access.user.accessHint')">
        <p v-if="user.isAdmin" class="px-4 py-4 text-sm text-base-content/70">{{ t('access.user.adminAccess') }}</p>
        <AccessList v-else :user="user.id" />
      </AccessBlock>

      <AccessBlock :title="t('access.user.role')" :hint="isSelf ? t('access.user.notYourself') : t('access.user.roleHint')">
        <SettingRow :title="t('access.user.admin')" :hint="t('access.user.adminHint')" :model-value="user.isAdmin" :disabled="isSelf || busy" @update:model-value="setAdmin" />
        <template v-if="!user.isAdmin">
          <SettingRow class="border-t border-base-300" :title="t('access.user.manager')" :hint="t('access.user.managerHint')" :model-value="user.isUserManager" :disabled="isSelf || busy" @update:model-value="setManager" />
          <SettingRow class="border-t border-base-300" :title="t('access.user.storage')" :hint="t('access.user.storageHint')" :model-value="user.capabilities.some(c => c.capability === 'storage')" :disabled="isSelf || busy" @update:model-value="setStorage" />
        </template>
      </AccessBlock>

      <AccessBlock :title="t('access.user.server')">
        <p v-if="identityError" role="alert" class="px-4 py-3 text-sm text-error">{{ identityError }}</p>
        <template v-else>
          <SettingRow :title="t('access.user.network')" :hint="t('access.user.networkHint')" :model-value="user.sambaEnabled" :disabled="isSelf || busy" @update:model-value="setNetwork" />
          <SettingRow class="border-t border-base-300" :title="t('access.user.linux')" :hint="t('access.user.linuxHint')">
            <span v-if="identity?.linuxExists" class="shrink-0 text-right font-mono text-xs text-base-content/80">{{ user.username }}<span class="block text-base-content/60">uid {{ identity.uid }}</span></span>
            <span v-else-if="identity" class="shrink-0 text-xs text-warning">{{ t('access.user.missing') }}</span>
          </SettingRow>
          <p v-if="issue" class="flex items-start gap-2 border-t border-base-300 px-4 py-3 text-xs text-warning"><TriangleAlertIcon class="mt-px size-3.5 shrink-0" aria-hidden="true" />{{ t(`access.user.issue.${issue}`) }}</p>
        </template>
      </AccessBlock>
    </template>

    <AccessBlock v-if="!isSelf && (isAdmin || !user.isAdmin)" :title="t('access.user.account')">
      <SettingRow v-if="isAdmin" :title="t('access.reset.row')" :hint="t('access.reset.rowHint')">
        <Button variant="outline" size="sm" class="shrink-0" :disabled="busy" @click="resetting = true">{{ t('access.reset.open') }}</Button>
      </SettingRow>
      <SettingRow v-if="twoFactor" :class="isAdmin && 'border-t border-base-300'" :title="t('twoFactor.reset')" :hint="t('twoFactor.onForAccount')">
        <Button variant="outline" size="sm" class="shrink-0" :disabled="busy" @click="resetTwoFactor">{{ t('twoFactor.turnOff') }}</Button>
      </SettingRow>
      <SettingRow :class="(isAdmin || twoFactor) && 'border-t border-base-300'" :title="t('access.user.delete')" :hint="t('access.user.deleteHint')">
        <Button variant="outline" size="sm" class="shrink-0 text-error" :disabled="busy" @click="remove">{{ t('access.delete') }}</Button>
      </SettingRow>
    </AccessBlock>
    <ResetPasswordDialog v-if="resetting" :user="user" :two-factor="twoFactor" @close="resetting = false; loadIdentity()" />
    <template #foot>{{ t('access.user.since', { date: formatDay(user.createdAt) }) }}</template>
  </AccessPage>
</template>
