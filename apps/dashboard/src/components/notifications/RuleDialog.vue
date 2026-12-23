<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { Checkbox } from '@/components/ui/checkbox'
import { ref, computed } from 'vue'
import { trpc } from '../../lib/trpc'
import Modal from '../ui/Modal.vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'

const { t } = useI18n()

const props = defineProps<{
  rule: null | { id: string; name: string; sourcePrefix: string; minSeverity: string; connectorIds: string; enabled: boolean }
  connectors: Array<{ id: string; name: string }>
}>()
const emit = defineEmits<{ close: []; saved: [] }>()

const name = ref('')
const sourcePrefix = ref('')
const minSeverity = ref('warning')
const selectedIds = ref<string[]>([])
const enabled = ref(true)

const saving = ref(false)
const saveError = ref('')

name.value = props.rule?.name ?? ''
sourcePrefix.value = props.rule?.sourcePrefix ?? ''
minSeverity.value = props.rule?.minSeverity ?? 'warning'
enabled.value = props.rule?.enabled ?? true

try {
  const parsed = JSON.parse(props.rule?.connectorIds ?? '[]') as unknown
  if (Array.isArray(parsed)) selectedIds.value = parsed.filter((x): x is string => typeof x === 'string')
} catch {
  selectedIds.value = []
}

const options = computed(() => [{ id: 'inapp', name: t('uis.settings.NotificationsSection.inAppBell') }, ...props.connectors])

async function save() {
  if (saving.value) return
  saving.value = true
  saveError.value = ''
  const payload = {
    name: name.value.trim(),
    sourcePrefix: sourcePrefix.value,
    minSeverity: minSeverity.value as 'info' | 'warning' | 'critical',
    connectorIds: selectedIds.value,
    enabled: enabled.value,
  }
  try {
    if (props.rule) {
      await trpc.notifications.rules.update.mutate({ id: props.rule.id, ...payload })
    } else {
      await trpc.notifications.rules.create.mutate(payload)
    }
    emit('saved')
  } catch (e: any) {
    saveError.value = e?.message ?? t('texts.failedToSaveRule')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <Modal panel-class="w-full max-w-sm" @close="emit('close')">
    <template #header>
      <h3 class="text-sm font-semibold text-base-content">
        {{ rule ? t('texts.editRule') : t('texts.addRule') }}
      </h3>
    </template>

    <div class="p-5 space-y-4">
      <div class="space-y-1.5">
        <label class="block text-xs text-base-content/70">{{ t('texts.name') }}</label>
        <Input v-model="name" :placeholder="t('texts.allAlerts')" />
      </div>

      <div class="space-y-1.5">
        <label class="block text-xs text-base-content/70">{{ t('texts.sourcePrefix') }}</label>
        <Input v-model="sourcePrefix" :placeholder="t('texts.emptyAllSourcesEGStorage')" class="font-mono" />
      </div>

      <div class="space-y-1.5">
        <label class="block text-xs text-base-content/70">{{ t('texts.minSeverity') }}</label>
        <NativeSelect v-model="minSeverity">
          <NativeSelectOption value="info">{{ t('texts.info') }}</NativeSelectOption>
          <NativeSelectOption value="warning">{{ t('texts.warning') }}</NativeSelectOption>
          <NativeSelectOption value="critical">{{ t('texts.critical') }}</NativeSelectOption>
        </NativeSelect>
        <p class="text-xs text-base-content/70">{{ t('texts.eventsBelowThisSeverityAreIgnored') }}</p>
      </div>

      <div class="space-y-1.5">
        <label class="block text-xs text-base-content/70">{{ t('texts.targets') }}</label>
        <label
          v-for="opt in options" :key="opt.id"
          class="flex items-center gap-2 text-sm text-base-content/80 cursor-pointer"
        >
          <Checkbox :model-value="selectedIds.includes(opt.id)" @update:model-value="checked => selectedIds = checked === true ? [...selectedIds, opt.id] : selectedIds.filter(id => id !== opt.id)" />
          {{ opt.name }}
        </label>
        <p v-if="selectedIds.length === 0" class="text-xs text-error">{{ t('texts.pickAtLeastOneTarget') }}</p>
      </div>

      <label class="flex items-center gap-2 text-sm text-base-content/80 cursor-pointer">
        <Checkbox v-model="enabled" />
        {{ t('texts.enabled') }}
      </label>

      <p v-if="saveError" role="alert" class="status-text text-error"><span class="status-tag">[ERR]</span> {{ saveError }}</p>
    </div>

    <template #footer>
      <div class="flex-1" />
      <Button variant="ghost" size="sm" type="button" @click="emit('close')">{{ t('texts.cancel') }}</Button>
      <Button size="sm"
        type="button"
        :disabled="saving || !name.trim() || selectedIds.length === 0"
        @click="save"
      >
        {{ saving ? t('texts.saving') : t('texts.save') }}
      </Button>
    </template>
  </Modal>
</template>
