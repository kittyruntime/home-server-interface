<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { CheckIcon, CopyIcon, RefreshCwIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import BusyLabel from '../ui/BusyLabel.vue'
import Modal from '../ui/Modal.vue'
import { trpc } from '../../lib/trpc'
import { copyText } from '../../lib/copy-text'
import { temporaryPassword } from '../../lib/temporary-password'

const props = defineProps<{ user: { id: string; username: string; displayName: string | null }; twoFactor: boolean }>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()

const modal = ref<InstanceType<typeof Modal> | null>(null)
const password = ref(temporaryPassword())
const mustChange = ref(true)
const busy = ref(false)
const error = ref('')
const done = ref<{ network: boolean | null } | null>(null)
const copied = ref(false)
const name = computed(() => props.user.displayName || props.user.username)

async function reset() {
  if (busy.value || password.value.length < 6) return
  busy.value = true
  error.value = ''
  try {
    done.value = await trpc.user.resetPassword.mutate({ userId: props.user.id, password: password.value, mustChange: mustChange.value })
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    busy.value = false
  }
}
async function copy() {
  copied.value = await copyText(password.value)
}
</script>

<template>
  <!-- Once done, a stray click outside must not lose the password. -->
  <Modal ref="modal" :prevent-close="busy" :close-on-backdrop="!done" @close="emit('close')">
    <template #header><h2 class="text-base font-semibold text-base-content">{{ t('access.reset.title', { name }) }}</h2></template>

    <div v-if="done" class="space-y-4 px-6 py-5">
      <p role="status" class="text-sm text-base-content">{{ t('access.reset.done') }}</p>
      <div class="flex items-center justify-between gap-3 rounded-field bg-base-200 px-4 py-3">
        <code class="select-all break-all font-mono text-lg text-base-content">{{ password }}</code>
        <Button variant="outline" size="sm" class="shrink-0" @click="copy"><component :is="copied ? CheckIcon : CopyIcon" aria-hidden="true" />{{ copied ? t('access.reset.copied') : t('access.reset.copy') }}</Button>
      </div>
      <p v-if="done.network === false" class="text-sm text-warning">{{ t('access.reset.noNetwork') }}</p>
      <p v-if="twoFactor" class="text-sm text-base-content/70">{{ t('access.reset.twoFactor') }}</p>
    </div>

    <form v-else id="reset-password" class="space-y-4 px-6 py-5" autocomplete="off" @submit.prevent="reset">
      <div>
        <label for="reset-password-value" class="mb-1.5 block text-xs text-base-content/70">{{ t('access.reset.password') }}</label>
        <div class="flex items-center gap-2">
          <Input id="reset-password-value" v-model="password" class="font-mono" maxlength="128" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="reset-password-hint" />
          <Button variant="ghost" size="icon-sm" type="button" class="shrink-0" :aria-label="t('access.reset.another')" :tooltip="t('access.reset.another')" @click="password = temporaryPassword()"><RefreshCwIcon aria-hidden="true" /></Button>
        </div>
        <p id="reset-password-hint" class="mt-1.5 text-xs text-base-content/70">{{ t('access.reset.hint') }}</p>
      </div>
      <label class="flex cursor-pointer items-center gap-2.5 text-sm text-base-content"><Checkbox v-model="mustChange" />{{ t('access.reset.mustChange') }}</label>
      <p class="text-xs text-base-content/70">{{ t('access.reset.effects') }}<template v-if="twoFactor"> {{ t('access.reset.twoFactor') }}</template></p>
      <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
    </form>

    <template #footer>
      <Button v-if="done" size="sm" class="ml-auto" @click="modal?.requestClose()">{{ t('access.reset.finish') }}</Button>
      <template v-else>
        <Button variant="ghost" size="sm" class="ml-auto" :disabled="busy" @click="modal?.requestClose()">{{ t('access.cancel') }}</Button>
        <Button type="submit" form="reset-password" size="sm" :disabled="busy || password.length < 6"><BusyLabel :busy="busy">{{ t('access.reset.submit') }}</BusyLabel></Button>
      </template>
    </template>
  </Modal>
</template>
