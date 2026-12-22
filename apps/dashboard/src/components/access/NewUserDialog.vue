<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { EyeIcon, EyeOffIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import BusyLabel from '../ui/BusyLabel.vue'
import Modal from '../ui/Modal.vue'
import { applyPlanned } from '../../lib/plan'
import { useAccess } from '../../lib/access-store'
import { useToast } from '../../lib/toast'

const emit = defineEmits<{ close: []; created: [id: string | null] }>()
const { t } = useI18n()
const toast = useToast()
const { users, groups, setMember } = useAccess()

const modal = ref<InstanceType<typeof Modal> | null>(null)
const username = ref('')
const displayName = ref('')
const password = ref('')
const reveal = ref(false)
const memberOf = ref<string[]>([])
const busy = ref(false)
const error = ref('')

// The name is also the person's Linux and network account (checked again by
// the server).
const name = computed(() => username.value.trim())
const nameError = computed(() => {
  if (!name.value) return ''
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(name.value)) return t('access.users.badName')
  return users.value.some(u => u.username === name.value) ? t('access.users.takenName') : ''
})
const ready = computed(() => !!name.value && !nameError.value && password.value.length >= 6)

async function create() {
  if (!ready.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const reply = await applyPlanned('user.create',
      { username: name.value, password: password.value, displayName: displayName.value.trim() || undefined },
      { domain: 'users', title: t('access.users.createNamed', { name: name.value }), actionLabel: t('access.users.create') })
    const id = (reply.user as { id: string } | null)?.id ?? null
    // The account is there whatever happens to its groups.
    if (id) await Promise.all(memberOf.value.map(g => setMember(g, id, true))).catch(e => toast.error((e as Error).message))
    toast.success(t('access.users.created', { name: name.value }))
    emit('created', id)
  } catch (e) {
    error.value = (e as Error).message // empty when cancelled in the review
  } finally {
    busy.value = false
  }
}
const toggle = (id: string, on: boolean) => { memberOf.value = on ? [...memberOf.value, id] : memberOf.value.filter(x => x !== id) }
</script>

<template>
  <Modal ref="modal" :prevent-close="busy" @close="emit('close')">
    <template #header><h2 class="text-base font-semibold text-base-content">{{ t('access.users.new') }}</h2></template>
    <form id="new-user" class="space-y-4 px-6 py-5" autocomplete="off" @submit.prevent="create">
      <div>
        <label for="new-user-name" class="mb-1.5 block text-xs text-base-content/70">{{ t('access.users.username') }}</label>
        <Input id="new-user-name" v-model="username" class="font-mono" placeholder="alice" autocapitalize="none" spellcheck="false" autocomplete="off" maxlength="32" :aria-invalid="!!nameError" aria-describedby="new-user-name-hint" />
        <p id="new-user-name-hint" :class="['mt-1.5 text-xs', nameError ? 'text-error' : 'text-base-content/70']">{{ nameError || t('access.users.usernameHint') }}</p>
      </div>
      <div>
        <label for="new-user-display" class="mb-1.5 block text-xs text-base-content/70">{{ t('access.users.displayName') }}</label>
        <Input id="new-user-display" v-model="displayName" placeholder="Alice Martin" maxlength="64" autocomplete="off" />
      </div>
      <div>
        <label for="new-user-password" class="mb-1.5 block text-xs text-base-content/70">{{ t('access.users.password') }}</label>
        <div class="relative">
          <Input id="new-user-password" v-model="password" :type="reveal ? 'text' : 'password'" class="pr-10" autocomplete="new-password" maxlength="128" aria-describedby="new-user-password-hint" />
          <Button variant="ghost" size="icon-xs" type="button" class="absolute right-2 top-1/2 -translate-y-1/2 text-base-content/70" :aria-pressed="reveal" :aria-label="t('access.users.showPassword')" :tooltip="t('access.users.showPassword')" @click="reveal = !reveal">
            <component :is="reveal ? EyeOffIcon : EyeIcon" aria-hidden="true" />
          </Button>
        </div>
        <p id="new-user-password-hint" class="mt-1.5 text-xs text-base-content/70">{{ t('access.users.passwordHint') }}</p>
      </div>
      <fieldset v-if="groups.length">
        <legend class="mb-1.5 text-xs text-base-content/70">{{ t('access.users.groups') }}</legend>
        <div class="flex flex-wrap gap-x-5 gap-y-2">
          <label v-for="g in groups" :key="g.id" class="flex cursor-pointer items-center gap-2 text-sm text-base-content">
            <Checkbox :model-value="memberOf.includes(g.id)" @update:model-value="v => toggle(g.id, v === true)" />{{ g.name }}
          </label>
        </div>
      </fieldset>
      <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
    </form>
    <template #footer>
      <Button variant="ghost" size="sm" class="ml-auto" :disabled="busy" @click="modal?.requestClose()">{{ t('access.cancel') }}</Button>
      <Button type="submit" form="new-user" size="sm" :disabled="!ready || busy"><BusyLabel :busy="busy">{{ t('access.users.create') }}</BusyLabel></Button>
    </template>
  </Modal>
</template>
