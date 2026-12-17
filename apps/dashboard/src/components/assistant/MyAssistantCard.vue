<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { onMounted, ref } from 'vue'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import BusyLabel from '../ui/BusyLabel.vue'
import LoadingState from '../ui/LoadingState.vue'
import ErrorState from '../ui/ErrorState.vue'
import { trpc } from '../../lib/trpc'
import { useToast } from '../../lib/toast'
import { refreshAssistantStatus } from '../../lib/assistant'

// What each account sets for its own assistant: the model (among those the
// administrator allows), what it should know about the person, and whether it
// may only look. It never opens more than the administrator allows.

const emit = defineEmits<{ saved: [] }>()
const { t } = useI18n()
const toast = useToast()

type Status = Awaited<ReturnType<typeof trpc.assistant.status.query>>

const INSTRUCTIONS_MAX = 2000

const loading = ref(true)
const error = ref('')
const saving = ref(false)
const status = ref<Status | null>(null)
const model = ref('')
const instructions = ref('')
const readOnly = ref(false)

async function load() {
  loading.value = true
  error.value = ''
  try {
    const [s, p] = await Promise.all([trpc.assistant.status.query(), trpc.assistant.profile.query()])
    status.value = s
    model.value = p.model
    instructions.value = p.instructions
    readOnly.value = p.readOnly
  } catch (e: any) {
    error.value = e?.message ?? t('assistant.mine.loadFailed')
  } finally {
    loading.value = false
  }
}

async function save() {
  saving.value = true
  try {
    const saved = await trpc.assistant.saveProfile.mutate({ model: model.value, instructions: instructions.value, readOnly: readOnly.value })
    model.value = saved.model
    toast.success(t('assistant.mine.saved'))
    await refreshAssistantStatus()
    status.value = await trpc.assistant.status.query()
    emit('saved')
  } catch (e: any) {
    toast.error(e?.message ?? t('assistant.mine.saveFailed'))
  } finally {
    saving.value = false
  }
}

onMounted(load)
</script>

<template>
  <LoadingState v-if="loading" />
  <ErrorState v-else-if="error" :message="error" :retry-label="t('common.retry')" @retry="load" />
  <Card v-else class="gap-4 px-4 py-4">
    <div class="min-w-0">
      <p class="text-sm font-medium text-base-content">{{ t('assistant.mine.title') }}</p>
      <p class="mt-0.5 text-xs text-base-content/70">{{ t('assistant.mine.intro') }}</p>
    </div>

    <div v-if="status && status.models.length > 1" class="space-y-1 border-t border-base-300 pt-4">
      <label for="my-assistant-model" class="block text-xs text-base-content/70 mb-1">{{ t('assistant.mine.model') }}</label>
      <NativeSelect id="my-assistant-model" v-model="model" class="w-full font-mono text-sm">
        <NativeSelectOption v-for="(m, i) in status.models" :key="m" :value="m">
          {{ i === 0 ? t('assistant.modelDefault', { model: m }) : m }}
        </NativeSelectOption>
      </NativeSelect>
      <p class="text-xs text-base-content/70">{{ t('assistant.mine.modelHint') }}</p>
    </div>

    <div class="border-t border-base-300 pt-4">
      <label for="my-assistant-instructions" class="block text-xs text-base-content/70 mb-1">{{ t('assistant.mine.instructions') }}</label>
      <Textarea id="my-assistant-instructions" v-model="instructions" :maxlength="INSTRUCTIONS_MAX" rows="4" class="min-h-24 resize-y px-3 py-2 text-sm" :placeholder="t('assistant.mine.instructionsPlaceholder')" />
      <div class="mt-1 flex items-start justify-between gap-3">
        <p class="text-xs text-base-content/70">{{ t('assistant.mine.instructionsHint') }}</p>
        <p class="shrink-0 font-mono text-xs tabular-nums text-base-content/70" aria-live="off">{{ instructions.length }}/{{ INSTRUCTIONS_MAX }}</p>
      </div>
    </div>

    <div class="flex items-start justify-between gap-4 border-t border-base-300 pt-4">
      <div class="min-w-0">
        <p class="text-sm text-base-content">{{ t('assistant.mine.readOnly') }}</p>
        <p class="mt-0.5 text-xs text-base-content/70">{{ status?.adminReadOnly ? t('assistant.mine.readOnlyAdmin') : t('assistant.mine.readOnlyHint') }}</p>
      </div>
      <Switch
        :model-value="!!status?.adminReadOnly || readOnly" :disabled="!!status?.adminReadOnly"
        :aria-label="t('assistant.mine.readOnly')" @update:model-value="v => readOnly = v === true"
      />
    </div>

    <div class="flex justify-end">
      <Button size="sm" :disabled="saving" @click="save">
        <BusyLabel :busy="saving" :busy-label="t('assistant.mine.saving')">{{ t('common.save') }}</BusyLabel>
      </Button>
    </div>
  </Card>
</template>
