<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { XIcon } from '@lucide/vue'
import { Checkbox } from '@/components/ui/checkbox'
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { trpc } from '../../lib/trpc'
import Modal from '../ui/Modal.vue'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'

const { t } = useI18n()

type PublicConnector = Awaited<ReturnType<typeof trpc.notifications.connectors.list.query>>[number]
type Presets = Awaited<ReturnType<typeof trpc.notifications.connectors.presets.query>>
type WebhookPreset = Presets['webhook'][number]

const props = defineProps<{ connector: null | PublicConnector }>()
const emit = defineEmits<{ close: []; saved: [] }>()

const presets = ref<Presets | null>(null)
const type = ref<'webhook' | 'smtp'>(props.connector?.type ?? 'webhook')
const format = ref(type.value === 'smtp' ? 'generic' : 'custom')
const name = ref(props.connector?.name ?? '')
const enabled = ref(props.connector?.enabled ?? true)
const rateLimit = ref(props.connector?.rateLimitPerMinute ?? 10)

// Webhook fields. Saved secrets come back masked and are kept when unchanged.
const method = ref(props.connector?.method ?? 'POST')
const url = ref(props.connector?.type === 'webhook' ? props.connector.url : '')
const bodyTemplate = ref(props.connector?.bodyTemplate ?? '')
const headerRows = ref<Array<{ key: string; value: string }>>(headersToRows(props.connector?.headers ?? '{}'))

// SMTP fields. The saved password is never sent back: empty means "keep".
const smtp = ref({
  host: props.connector?.smtp?.host ?? '',
  port: props.connector?.smtp?.port ?? 587,
  security: (props.connector?.smtp?.security ?? 'starttls') as 'starttls' | 'tls' | 'none',
  username: props.connector?.smtp?.username ?? '',
  password: '',
  from: props.connector?.smtp?.from ?? '',
  to: (props.connector?.smtp?.to ?? []).join(', '),
  subjectTemplate: props.connector?.smtp?.subjectTemplate ?? '',
  bodyTemplate: props.connector?.smtp?.bodyTemplate ?? '',
})
const passwordSet = props.connector?.smtp?.passwordSet ?? false

const saving = ref(false)
const saveError = ref('')

function headersToRows(json: string) {
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>
    return Object.entries(parsed).map(([k, v]) => ({ key: k, value: String(v ?? '') }))
  } catch { return [] }
}

function applyPreset(p: WebhookPreset) {
  method.value = p.method
  url.value = p.url
  bodyTemplate.value = p.bodyTemplate
  headerRows.value = headersToRows(p.headers)
}

function addHeaderRow() { headerRows.value.push({ key: '', value: '' }) }
function removeHeaderRow(i: number) { headerRows.value.splice(i, 1) }

const headersJson = computed(() =>
  JSON.stringify(Object.fromEntries(headerRows.value.map(r => [r.key, r.value]).filter(([k]) => k))),
)

const formatOptions = computed(() => type.value === 'smtp' ? presets.value?.smtp ?? [] : presets.value?.webhook ?? [])
// What the chosen target needs (an address, a setting), from the preset.
const formatHint = computed(() => type.value === 'smtp' ? '' : presets.value?.webhook.find(p => p.id === format.value)?.hint ?? '')

watch(format, id => {
  if (type.value === 'smtp') {
    const p = presets.value?.smtp.find(x => x.id === id)
    if (p) Object.assign(smtp.value, { host: p.host, port: p.port, security: p.security })
  } else {
    const p = presets.value?.webhook.find(x => x.id === id)
    if (p) applyPreset(p)
  }
})

watch(type, t => { format.value = t === 'smtp' ? 'generic' : 'custom' })

onMounted(async () => {
  try {
    presets.value = await trpc.notifications.connectors.presets.query()
  } catch {
    presets.value = null
  }
  if (!props.connector) {
    const custom = presets.value?.webhook.find(p => p.id === 'custom')
    if (custom) applyPreset(custom)
  }
  if (!smtp.value.subjectTemplate) smtp.value.subjectTemplate = presets.value?.emailDefaults.subjectTemplate ?? ''
  if (!smtp.value.bodyTemplate) smtp.value.bodyTemplate = presets.value?.emailDefaults.bodyTemplate ?? ''
})

const recipients = computed(() => smtp.value.to.split(/[,\s]+/).map(s => s.trim()).filter(Boolean))

const part = computed(() => type.value === 'smtp'
  ? { type: 'smtp' as const, smtp: { ...smtp.value, port: Number(smtp.value.port), to: recipients.value } }
  : { type: 'webhook' as const, method: method.value as 'POST' | 'PUT', url: url.value, headers: headersJson.value, bodyTemplate: bodyTemplate.value })

const canSubmit = computed(() => type.value === 'smtp'
  ? !!smtp.value.host.trim() && !!smtp.value.from.trim() && recipients.value.length > 0
  : !!url.value.trim())

const testInput = computed(() => ({ ...part.value, id: props.connector?.id }))

// The preview never needs the SMTP password: keep it off the wire while typing.
const previewInput = computed(() => {
  const p = part.value
  return { ...(p.type === 'smtp' ? { ...p, smtp: { ...p.smtp, password: '' } } : p), id: props.connector?.id }
})

const preview = ref<Awaited<ReturnType<typeof trpc.notifications.renderPreview.mutate>> | null>(null)
const previewError = ref('')

let previewTimer: ReturnType<typeof setTimeout> | null = null
let previewSeq = 0

async function runPreview() {
  if (!canSubmit.value) {
    preview.value = null
    previewError.value = ''
    return
  }
  const seq = ++previewSeq
  try {
    const r = await trpc.notifications.renderPreview.mutate(previewInput.value)
    if (seq === previewSeq) {
      preview.value = r
      previewError.value = ''
    }
  } catch (e: any) {
    if (seq === previewSeq) {
      preview.value = null
      previewError.value = e?.message ?? t('texts.previewFailed')
    }
  }
}

watch(previewInput, () => {
  if (previewTimer) clearTimeout(previewTimer)
  previewTimer = setTimeout(runPreview, 400)
}, { immediate: true })

onUnmounted(() => {
  if (previewTimer) clearTimeout(previewTimer)
})

const prettyBody = computed(() => {
  if (preview.value?.type !== 'webhook') return ''
  try {
    return JSON.stringify(JSON.parse(preview.value.request.body), null, 2)
  } catch {
    return preview.value.request.body
  }
})

const testing = ref(false)
const testResult = ref<{ ok: boolean; status?: number; error?: string } | null>(null)

const testLine = computed(() => {
  if (!testResult.value) return null
  if (testResult.value.ok) return { ok: true, text: testResult.value.status !== undefined ? t('texts.sentHttp', { p0: testResult.value.status }) : t('texts.sent') }
  return { ok: false, text: testResult.value.error ?? t('texts.testFailed') }
})

async function sendTest() {
  if (!canSubmit.value || testing.value) return
  testing.value = true
  testResult.value = null
  try {
    testResult.value = await trpc.notifications.testConnector.mutate(testInput.value)
  } catch (e: any) {
    testResult.value = { ok: false, error: e?.message ?? t('texts.testFailed') }
  } finally {
    testing.value = false
  }
}

async function save() {
  if (saving.value) return
  saving.value = true
  saveError.value = ''
  const payload = { ...part.value, name: name.value.trim(), enabled: enabled.value, rateLimitPerMinute: Number(rateLimit.value) || 10 }
  try {
    if (props.connector) await trpc.notifications.connectors.update.mutate({ id: props.connector.id, ...payload })
    else await trpc.notifications.connectors.create.mutate(payload)
    emit('saved')
  } catch (e: any) {
    saveError.value = e?.message ?? t('texts.failedToSaveConnector')
  } finally {
    saving.value = false
  }
}

const bodyPlaceholder = '{ "message": "{{event.message}}" }'
const variableHint = t('texts.variableHint', { a: '{{event.source}}', b: '{{event.severity}}', c: '{{event.message}}' })
</script>

<template>
  <Modal panel-class="w-full max-w-xl" @close="emit('close')">
    <template #header>
      <h3 class="text-sm font-semibold text-base-content">
        {{ connector ? t('texts.editConnector') : t('texts.addConnector') }}
      </h3>
    </template>

    <div class="p-5 space-y-4">
      <p v-if="connector?.secretsUnreadable" class="text-xs text-error">
        {{ t('texts.savedSecretsCanNoLongerBeRead') }}
      </p>

      <div class="flex gap-2">
        <div class="space-y-1.5 w-40 shrink-0">
          <label class="block text-xs text-base-content/70">{{ t('texts.type') }}</label>
          <NativeSelect v-if="!connector" v-model="type">
            <NativeSelectOption value="webhook">Webhook</NativeSelectOption>
            <NativeSelectOption value="smtp">{{ t('texts.emailSmtp') }}</NativeSelectOption>
          </NativeSelect>
          <p v-else class="py-1.5"><Badge variant="secondary">{{ type === 'smtp' ? t('texts.email') : 'webhook' }}</Badge></p>
        </div>
        <div class="space-y-1.5 flex-1 min-w-0">
          <label class="block text-xs text-base-content/70">{{ t('texts.format') }}</label>
          <NativeSelect v-model="format">
            <NativeSelectOption v-for="p in formatOptions" :key="p.id" :value="p.id">{{ p.id === 'custom' ? t('texts.customFormat') : p.label }}</NativeSelectOption>
          </NativeSelect>
        </div>
      </div>
      <p class="text-xs text-base-content/70 -mt-2">{{ t('texts.theFormatPrefillsTheFieldsBelowEverything') }}</p>
      <p v-if="formatHint" class="text-xs text-base-content/80 -mt-2">{{ formatHint }}</p>

      <div class="space-y-1.5">
        <label class="block text-xs text-base-content/70">{{ t('texts.name') }}</label>
        <Input v-model="name" :placeholder="type === 'smtp' ? t('texts.adminEmail') : t('texts.myDiscordChannel')" />
      </div>

      <template v-if="type === 'webhook'">
        <div class="flex gap-2">
          <div class="space-y-1.5 w-24 shrink-0">
            <label class="block text-xs text-base-content/70">{{ t('texts.method') }}</label>
            <NativeSelect v-model="method">
              <NativeSelectOption value="POST">POST</NativeSelectOption>
              <NativeSelectOption value="PUT">PUT</NativeSelectOption>
            </NativeSelect>
          </div>
          <div class="space-y-1.5 flex-1 min-w-0">
            <label class="block text-xs text-base-content/70">URL</label>
            <Input v-model="url" placeholder="https://example.com/hook" class="font-mono" />
          </div>
        </div>
        <p v-if="connector" class="text-xs text-base-content/70 -mt-2">{{ t('texts.theSavedUrlIsHiddenLeaveIt') }}</p>

        <div class="space-y-1.5">
          <div class="flex items-center justify-between">
            <label class="block text-xs text-base-content/70">{{ t('texts.headers') }}</label>
            <Button variant="link" type="button" class="h-auto p-0 text-primary" @click="addHeaderRow">{{ t('texts.addHeader') }}</Button>
          </div>
          <div v-for="(row, i) in headerRows" :key="i" class="flex items-center gap-1.5">
            <Input v-model="row.key" :placeholder="t('texts.key')" class="flex-1 min-w-0 font-mono text-xs" />
            <Input v-model="row.value" :placeholder="t('texts.value2')" class="flex-[2] min-w-0 font-mono text-xs" />
            <Button variant="ghost" size="icon-sm"
              type="button" :tooltip="t('texts.removeHeader')" :aria-label="t('texts.removeHeader')"
              class="text-base-content/70 hover:text-base-content shrink-0"
              @click="removeHeaderRow(i)"
            >
              <XIcon class="w-3.5 h-3.5" aria-hidden="true" />
            </Button>
          </div>
          <p v-if="headerRows.length === 0" class="text-xs text-base-content/70">{{ t('texts.noHeaders') }}</p>
          <p v-else-if="connector" class="text-xs text-base-content/70">{{ t('texts.headerValuesOtherThanContentTypeAre') }}</p>
        </div>

        <div class="space-y-1.5">
          <label class="block text-xs text-base-content/70">{{ t('texts.bodyTemplate') }}</label>
          <Textarea v-model="bodyTemplate" rows="7" :placeholder="bodyPlaceholder" class="font-mono text-xs resize-none" />
          <p class="text-xs text-base-content/70">{{ variableHint }}</p>
        </div>
      </template>

      <template v-else>
        <div class="flex gap-2">
          <div class="space-y-1.5 flex-1 min-w-0">
            <label class="block text-xs text-base-content/70">{{ t('texts.smtpServer') }}</label>
            <Input v-model="smtp.host" placeholder="smtp.example.com" class="font-mono" />
          </div>
          <div class="space-y-1.5 w-24 shrink-0">
            <label class="block text-xs text-base-content/70">{{ t('texts.port') }}</label>
            <Input v-model.number="smtp.port" type="number" min="1" max="65535" />
          </div>
          <div class="space-y-1.5 w-32 shrink-0">
            <label class="block text-xs text-base-content/70">{{ t('texts.security') }}</label>
            <NativeSelect v-model="smtp.security">
              <NativeSelectOption value="starttls">STARTTLS</NativeSelectOption>
              <NativeSelectOption value="tls">TLS</NativeSelectOption>
              <NativeSelectOption value="none">{{ t('texts.none') }}</NativeSelectOption>
            </NativeSelect>
          </div>
        </div>

        <div class="flex gap-2">
          <div class="space-y-1.5 flex-1 min-w-0">
            <label class="block text-xs text-base-content/70">{{ t('texts.username') }}</label>
            <Input v-model="smtp.username" autocomplete="off" :placeholder="t('texts.optional')" />
          </div>
          <div class="space-y-1.5 flex-1 min-w-0">
            <label class="block text-xs text-base-content/70">{{ t('texts.password') }}</label>
            <Input
              v-model="smtp.password" type="password" autocomplete="new-password"
              :placeholder="passwordSet ? t('texts.savedLeaveEmptyToKeep') : t('texts.optional')"
            />
          </div>
        </div>

        <div class="space-y-1.5">
          <label class="block text-xs text-base-content/70">{{ t('texts.from') }}</label>
          <Input v-model="smtp.from" placeholder="nas@example.com" />
        </div>
        <div class="space-y-1.5">
          <label class="block text-xs text-base-content/70">{{ t('texts.to') }}</label>
          <Input v-model="smtp.to" placeholder="admin@example.com, other@example.com" />
          <p class="text-xs text-base-content/70">{{ t('texts.separateAddressesWithCommas') }}</p>
        </div>

        <div class="space-y-1.5">
          <label class="block text-xs text-base-content/70">{{ t('texts.subjectTemplate') }}</label>
          <Input v-model="smtp.subjectTemplate" class="font-mono text-xs" />
        </div>
        <div class="space-y-1.5">
          <label class="block text-xs text-base-content/70">{{ t('texts.bodyTemplate') }}</label>
          <Textarea v-model="smtp.bodyTemplate" rows="7" class="font-mono text-xs resize-none" />
          <p class="text-xs text-base-content/70">{{ variableHint }}</p>
        </div>
      </template>

      <div class="space-y-1.5">
        <label class="block text-xs text-base-content/70">{{ t('texts.maxMessagesPerMinute') }}</label>
        <Input v-model.number="rateLimit" type="number" min="1" max="600" class="w-24" />
        <p class="text-xs text-base-content/70">{{ t('texts.extraMessagesWaitInTheQueueNone') }}</p>
      </div>

      <div class="space-y-1.5">
        <label class="block text-xs text-base-content/70">{{ t('texts.preview') }}</label>
        <p v-if="previewError" role="alert" class="status-text text-error"><span class="status-tag">[ERR]</span> {{ previewError }}</p>
        <div v-else-if="preview?.type === 'webhook'" class="rounded-lg border border-base-300 bg-base-200 p-3 font-mono text-xs text-base-content/80 space-y-2">
          <p class="break-all"><span class="font-bold text-base-content">{{ preview.request.method }}</span> {{ preview.request.url }}</p>
          <div v-if="Object.keys(preview.request.headers).length > 0" class="space-y-0.5">
            <p v-for="(v, k) in preview.request.headers" :key="k" class="break-all">{{ k }}: {{ v }}</p>
          </div>
          <pre class="whitespace-pre-wrap break-all max-h-48 overflow-y-auto">{{ prettyBody }}</pre>
        </div>
        <div v-else-if="preview?.type === 'smtp'" class="rounded-lg border border-base-300 bg-base-200 p-3 font-mono text-xs text-base-content/80 space-y-2">
          <div class="space-y-0.5">
            <p class="break-all"><span class="text-base-content/70">{{ t('texts.from2') }}</span> {{ preview.email.from }}</p>
            <p class="break-all"><span class="text-base-content/70">{{ t('texts.to2') }}</span> {{ preview.email.to.join(', ') }}</p>
            <p class="break-all"><span class="text-base-content/70">{{ t('texts.subject') }}</span> <span class="text-base-content">{{ preview.email.subject }}</span></p>
          </div>
          <pre class="whitespace-pre-wrap break-all max-h-48 overflow-y-auto">{{ preview.email.text }}</pre>
        </div>
        <p v-else class="text-xs text-base-content/70">
          {{ type === 'smtp' ? t('texts.enterAServerASenderAndA') : t('texts.enterAUrlToPreviewTheRendered') }}
        </p>
      </div>

      <label class="flex items-center gap-2 text-sm text-base-content/80 cursor-pointer">
        <Checkbox v-model="enabled" />
        {{ t('texts.enabled') }}
      </label>

      <p v-if="saveError" role="alert" class="status-text text-error"><span class="status-tag">[ERR]</span> {{ saveError }}</p>
    </div>

    <template #footer>
      <div class="flex items-center gap-2 flex-1 min-w-0">
        <Button variant="outline" size="sm" type="button" class="shrink-0" :disabled="!canSubmit || testing" @click="sendTest">
          {{ testing ? t('texts.sending') : t('texts.sendTest') }}
        </Button>
        <span
          v-if="testLine"
          :class="['text-xs truncate', testLine.ok ? 'text-success' : 'text-error']"
        >{{ testLine.text }}</span>
      </div>
      <Button variant="ghost" size="sm" type="button" @click="emit('close')">{{ t('texts.cancel') }}</Button>
      <Button size="sm"
        type="button"
        :disabled="saving || !name.trim() || !canSubmit"
        @click="save"
      >
        {{ saving ? t('texts.saving') : t('texts.save') }}
      </Button>
    </template>
  </Modal>
</template>
