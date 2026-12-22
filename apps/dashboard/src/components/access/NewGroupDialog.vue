<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import BusyLabel from '../ui/BusyLabel.vue'
import Modal from '../ui/Modal.vue'
import UserAvatar from '../UserAvatar.vue'
import { trpc } from '../../lib/trpc'
import { useToast } from '../../lib/toast'
import { useAccess } from '../../lib/access-store'
import { accessError } from './errors'

const emit = defineEmits<{ close: []; created: [id: string] }>()
const { t } = useI18n()
const toast = useToast()
const { users, groups, setMember } = useAccess()

const modal = ref<InstanceType<typeof Modal> | null>(null)
const name = ref('')
const members = ref<string[]>([])
const busy = ref(false)
const error = ref('')
// An administrator reaches every place already.
const people = computed(() => users.value.filter(u => !u.isAdmin))
const taken = computed(() => groups.value.some(g => g.name === name.value.trim()))

async function create() {
  if (!name.value.trim() || taken.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const { id } = await trpc.group.create.mutate({ name: name.value.trim() })
    await Promise.all(members.value.map(u => setMember(id, u, true))).catch(e => toast.error((e as Error).message))
    emit('created', id)
  } catch (e) {
    error.value = accessError(e)
  } finally {
    busy.value = false
  }
}
const toggle = (id: string, on: boolean) => { members.value = on ? [...members.value, id] : members.value.filter(x => x !== id) }
</script>

<template>
  <Modal ref="modal" :prevent-close="busy" @close="emit('close')">
    <template #header><h2 class="text-base font-semibold text-base-content">{{ t('access.groups.new') }}</h2></template>
    <form id="new-group" class="space-y-4 px-6 py-5" @submit.prevent="create">
      <div>
        <label for="new-group-name" class="mb-1.5 block text-xs text-base-content/70">{{ t('access.name') }}</label>
        <Input id="new-group-name" v-model="name" :placeholder="t('access.groups.example')" maxlength="64" autocomplete="off" :aria-invalid="taken" />
        <p v-if="taken" class="mt-1.5 text-xs text-error">{{ t('access.groups.taken') }}</p>
      </div>
      <fieldset v-if="people.length">
        <legend class="mb-1.5 text-xs text-base-content/70">{{ t('access.groups.members') }}</legend>
        <div class="max-h-60 divide-y divide-base-300 overflow-y-auto rounded-field border border-base-300">
          <label v-for="u in people" :key="u.id" class="flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-base-content/5">
            <Checkbox :model-value="members.includes(u.id)" @update:model-value="v => toggle(u.id, v === true)" />
            <UserAvatar :username="u.username" class="size-6 text-2xs" />
            <span class="min-w-0 truncate text-sm text-base-content">{{ u.username }}<span v-if="u.displayName" class="ml-2 text-xs text-base-content/70">{{ u.displayName }}</span></span>
          </label>
        </div>
      </fieldset>
      <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
    </form>
    <template #footer>
      <Button variant="ghost" size="sm" class="ml-auto" :disabled="busy" @click="modal?.requestClose()">{{ t('access.cancel') }}</Button>
      <Button type="submit" form="new-group" size="sm" :disabled="!name.trim() || taken || busy"><BusyLabel :busy="busy">{{ t('access.groups.create') }}</BusyLabel></Button>
    </template>
  </Modal>
</template>
