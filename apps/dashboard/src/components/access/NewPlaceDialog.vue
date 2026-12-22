<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import BusyLabel from '../ui/BusyLabel.vue'
import Modal from '../ui/Modal.vue'
import { trpc } from '../../lib/trpc'
import { accessError } from './errors'

const emit = defineEmits<{ close: []; created: [id: string] }>()
const { t } = useI18n()

const modal = ref<InstanceType<typeof Modal> | null>(null)
const name = ref('')
const path = ref('')
const busy = ref(false)
const error = ref('')
/** The folder is not there: the same button then creates it too. */
const missing = ref(false)
watch(path, () => { missing.value = false; error.value = '' })
const badPath = computed(() => !!path.value.trim() && !path.value.trim().startsWith('/'))
const ready = computed(() => !!name.value.trim() && !!path.value.trim() && !badPath.value)

async function create() {
  if (!ready.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    if (missing.value) await trpc.place.mkdir.mutate({ path: path.value.trim() })
    const { id } = await trpc.place.create.mutate({ name: name.value.trim(), path: path.value.trim() })
    emit('created', id)
  } catch (e) {
    if ((e as Error).message === 'Path does not exist') missing.value = true
    else error.value = accessError(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Modal ref="modal" :prevent-close="busy" @close="emit('close')">
    <template #header><h2 class="text-base font-semibold text-base-content">{{ t('access.places.new') }}</h2></template>
    <form id="new-place" class="space-y-4 px-6 py-5" @submit.prevent="create">
      <div>
        <label for="new-place-name" class="mb-1.5 block text-xs text-base-content/70">{{ t('access.name') }}</label>
        <Input id="new-place-name" v-model="name" :placeholder="t('access.places.example')" maxlength="100" autocomplete="off" />
        <p class="mt-1.5 text-xs text-base-content/70">{{ t('access.places.nameHint') }}</p>
      </div>
      <div>
        <label for="new-place-path" class="mb-1.5 block text-xs text-base-content/70">{{ t('access.places.folder') }}</label>
        <Input id="new-place-path" v-model="path" class="font-mono" placeholder="/srv/photos" autocomplete="off" autocapitalize="none" spellcheck="false" :aria-invalid="badPath || !!error" aria-describedby="new-place-path-hint" />
        <p id="new-place-path-hint" :class="['mt-1.5 text-xs', badPath ? 'text-error' : 'text-base-content/70']">{{ badPath ? t('access.places.absolute') : t('access.places.folderHint') }}</p>
      </div>
      <p v-if="missing" role="status" class="rounded-field bg-base-200 px-3 py-2 text-sm text-base-content">{{ t('access.places.missing') }}</p>
      <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
    </form>
    <template #footer>
      <Button variant="ghost" size="sm" class="ml-auto" :disabled="busy" @click="modal?.requestClose()">{{ t('access.cancel') }}</Button>
      <Button type="submit" form="new-place" size="sm" :disabled="!ready || busy"><BusyLabel :busy="busy">{{ missing ? t('access.places.createFolder') : t('access.places.create') }}</BusyLabel></Button>
    </template>
  </Modal>
</template>
