<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, ref } from 'vue'
import { trpc } from '../../lib/trpc'
import { applyPlanned, previewCodeOf, previewErrorOf } from '../../lib/plan'
import { randomId } from '../../lib/uuid'
import { asksRepositoryPassword, CLOUD_PROVIDERS, cloudTokenError, emptyRepositoryForm, locationSecretsRequired, repositoryFormOf, repositoryPayload, TOKEN_PROVIDERS, WEEKDAYS, weekday } from '../../lib/backup'
import PasswordReveal from './PasswordReveal.vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'

const { t } = useI18n()

type Repository = Awaited<ReturnType<typeof trpc.backup.status.query>>['repositories'][number]

const props = defineProps<{ repository: Repository | null; cloudInstalled?: boolean }>()
const emit = defineEmits<{ saved: []; cancel: [] }>()

const form = ref(props.repository ? repositoryFormOf(props.repository) : emptyRepositoryForm(randomId()))
const error = ref('')
// Set when the location already holds a repository (or the password typed was wrong).
const passwordNeeded = ref('')
const generated = ref('')

// On edit the stored secrets are not shown: a blank field keeps them. A new type
// has none stored, so its keys are required.
const secretsRequired = computed(() => locationSecretsRequired(props.repository?.type ?? null, form.value.type, props.repository?.provider, form.value.provider))
const tokenError = computed(() => form.value.type === 'rclone' && TOKEN_PROVIDERS.includes(form.value.provider) ? cloudTokenError(form.value.cloud.token) : '')
const authorizeCommand = computed(() => `rclone authorize "${form.value.provider}"`)
const secretPlaceholder = computed(() => secretsRequired.value ? '' : t('texts.unchanged'))

async function save() {
  error.value = ''
  if (tokenError.value) {
    error.value = tokenError.value
    return
  }
  try {
    const reply = await applyPlanned('backup.repository.save', repositoryPayload(form.value), {
      title: props.repository ? t('texts.editTheRepository', { p0: form.value.name.trim() }) : t('texts.addTheRepository', { p0: form.value.name.trim() }),
      actionLabel: t('uis.backups.RepositoryForm.saveRepository'),
    })
    if (typeof reply.password === 'string' && reply.password) generated.value = reply.password
    else emit('saved')
  } catch (e) {
    const refused = previewErrorOf(e)
    if (asksRepositoryPassword(previewCodeOf(e))) passwordNeeded.value = refused
    else if (refused) error.value = refused
    else if (e instanceof Error && e.message) error.value = e.message
  }
}
</script>

<template>
  <form class="frost rounded-xl text-base-content overflow-hidden p-5 space-y-4" @submit.prevent="save">
    <h3 class="text-sm font-semibold text-base-content">{{ repository ? t('texts.editRepository') : t('texts.newRepository') }}</h3>

    <div class="grid gap-3 sm:grid-cols-2">
      <label class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.name') }}
        <Input v-model="form.name" required maxlength="80" class="mt-1" :placeholder="t('ui.backups.RepositoryForm.usbDisk')" />
      </label>
      <label class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.type') }}
        <NativeSelect wrapper-class="mt-1" v-model="form.type">
          <NativeSelectOption value="local">{{ t('ui.backups.RepositoryForm.folderOnThisServer') }}</NativeSelectOption>
          <NativeSelectOption value="sftp">{{ t('ui.backups.RepositoryForm.sftpServer') }}</NativeSelectOption>
          <NativeSelectOption value="s3">{{ t('ui.backups.RepositoryForm.s3Bucket') }}</NativeSelectOption>
          <NativeSelectOption value="rest">{{ t('ui.backups.RepositoryForm.resticRestServer') }}</NativeSelectOption>
          <NativeSelectOption value="rclone" :disabled="!cloudInstalled && repository?.type !== 'rclone'">{{ t('ui.backups.RepositoryForm.cloudStorage') }}</NativeSelectOption>
        </NativeSelect>
      </label>
    </div>

    <label v-if="form.type === 'local'" class="block text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.folder') }}
      <Input v-model="form.path" required class="mt-1 font-mono" laceholder="/mnt/usb/restic" />
    </label>

    <div v-else-if="form.type === 'sftp'" class="grid gap-3 sm:grid-cols-2">
      <label class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.host') }}
        <Input v-model="form.host" required class="mt-1" :placeholder="t('ui.backups.RepositoryForm.backupExampleNet')" />
      </label>
      <label class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.sshUser') }}
        <Input v-model="form.user" required class="mt-1" laceholder="backup" />
      </label>
      <label class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.port') }}
        <Input v-model.number="form.port" type="number" min="1" max="65535" required class="mt-1 tabular-nums" />
      </label>
      <label class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.folderOnTheServer') }}
        <Input v-model="form.path" required class="mt-1 font-mono" laceholder="/srv/restic/hsi" />
      </label>
      <label class="text-xs text-base-content/80 sm:col-span-2">{{ t('ui.backups.RepositoryForm.sshKeyPath') }}
        <Input v-model="form.secrets.sshKeyPath" :required="secretsRequired" class="mt-1 font-mono" :placeholder="secretPlaceholder || '/root/.ssh/hsi_backup'" />
      </label>
      <p class="sm:col-span-2 text-2xs text-base-content/70">{{ t('ui.backups.RepositoryForm.theHostMustAlreadyExist') }}</p>
    </div>

    <div v-else-if="form.type === 's3'" class="grid gap-3 sm:grid-cols-2">
      <label class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.endpoint') }}
        <Input v-model="form.endpoint" required class="mt-1" :placeholder="t('ui.backups.RepositoryForm.s3EuWest1Amazonaws')" />
        <span class="mt-1 block text-2xs text-base-content/70">{{ t('ui.backups.RepositoryForm.httpsUnlessItStartsWith') }}</span>
      </label>
      <label class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.bucket') }}
        <Input v-model="form.bucket" required class="mt-1" laceholder="hsi-backups" />
      </label>
      <label class="text-xs text-base-content/80 sm:col-span-2">{{ t('ui.backups.RepositoryForm.prefixOptional') }}
        <Input v-model="form.path" class="mt-1 font-mono" laceholder="home" />
      </label>
      <label class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.accessKeyId') }}
        <Input v-model="form.secrets.accessKeyId" :required="secretsRequired" autocomplete="off" class="mt-1 font-mono" :placeholder="secretPlaceholder" />
      </label>
      <label class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.secretAccessKey') }}
        <Input v-model="form.secrets.secretAccessKey" :required="secretsRequired" type="password" autocomplete="new-password" class="mt-1" :placeholder="secretPlaceholder" />
      </label>
    </div>

    <div v-else-if="form.type === 'rclone'" class="grid gap-3 sm:grid-cols-2">
      <p v-if="!cloudInstalled" role="alert" class="sm:col-span-2 status-text text-warning"><span class="status-tag">[WARN]</span> {{ t('ui.backups.RepositoryForm.cloudUnavailable') }}</p>
      <label class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.provider') }}
        <NativeSelect v-model="form.provider" wrapper-class="mt-1">
          <NativeSelectOption value="drive">{{ CLOUD_PROVIDERS.drive }}</NativeSelectOption>
          <NativeSelectOption value="dropbox">{{ CLOUD_PROVIDERS.dropbox }}</NativeSelectOption>
          <NativeSelectOption value="b2">{{ CLOUD_PROVIDERS.b2 }}</NativeSelectOption>
          <NativeSelectOption v-if="form.provider === 'onedrive'" value="onedrive">{{ CLOUD_PROVIDERS.onedrive }}</NativeSelectOption>
          <NativeSelectOption value="other">{{ t('ui.backups.RepositoryForm.otherRclone') }}</NativeSelectOption>
        </NativeSelect>
      </label>
      <label class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.cloudFolder') }}
        <Input v-model="form.path" required class="mt-1 font-mono" placeholder="hsi-backups" />
      </label>
      <template v-if="TOKEN_PROVIDERS.includes(form.provider)">
        <div class="sm:col-span-2 space-y-1">
          <p class="text-2xs text-base-content/70">{{ t('ui.backups.RepositoryForm.cloudTokenHint') }}</p>
          <code class="block select-all rounded-md bg-base-200 px-2 py-1.5 font-mono text-xs break-all">{{ authorizeCommand }}</code>
        </div>
        <label class="text-xs text-base-content/80 sm:col-span-2">{{ t('ui.backups.RepositoryForm.cloudToken') }}
          <Textarea
            v-model="form.cloud.token" :required="secretsRequired" rows="3" spellcheck="false" autocomplete="off"
            class="mt-1 font-mono text-xs" :aria-invalid="!!tokenError" :placeholder="secretsRequired ? '{&quot;access_token&quot;:...}' : t('ui.backups.RepositoryForm.cloudKept')"
          />
          <span v-if="tokenError" class="mt-1 block text-2xs text-error">{{ tokenError }}</span>
        </label>
      </template>
      <template v-else-if="form.provider === 'b2'">
        <label class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.b2Account') }}
          <Input v-model="form.cloud.account" :required="secretsRequired" autocomplete="off" class="mt-1 font-mono" :placeholder="secretPlaceholder" />
        </label>
        <label class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.b2Key') }}
          <Input v-model="form.cloud.key" :required="secretsRequired" type="password" autocomplete="new-password" class="mt-1" :placeholder="secretPlaceholder" />
        </label>
      </template>
      <label v-else class="text-xs text-base-content/80 sm:col-span-2">{{ t('ui.backups.RepositoryForm.rcloneSettings') }}
        <Textarea
          v-model="form.cloud.config" :required="secretsRequired" rows="6" spellcheck="false" autocomplete="off"
          class="mt-1 font-mono text-xs" :placeholder="secretsRequired ? '[onedrive]\ntype = onedrive\ntoken = {...}\ndrive_id = ...\ndrive_type = personal' : t('ui.backups.RepositoryForm.cloudKept')"
        />
        <span class="mt-1 block text-2xs text-base-content/70">{{ t('ui.backups.RepositoryForm.rcloneSettingsHint') }}</span>
      </label>
    </div>

    <div v-else class="grid gap-3 sm:grid-cols-2">
      <label class="text-xs text-base-content/80 sm:col-span-2">{{ t('ui.backups.RepositoryForm.serverUrl') }}
        <Input v-model="form.url" required type="url" class="mt-1 font-mono" laceholder="https://backup.lan:8000/hsi/" />
      </label>
      <label class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.userOptional') }}
        <Input v-model="form.secrets.restUser" autocomplete="off" class="mt-1" :placeholder="secretPlaceholder" />
      </label>
      <label class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.passwordOptional') }}
        <Input v-model="form.secrets.restPassword" type="password" autocomplete="new-password" class="mt-1" :placeholder="secretPlaceholder" />
      </label>
    </div>

    <div v-if="passwordNeeded" class="space-y-2">
      <p class="status-text text-warning"><span class="status-tag">[WARN]</span> {{ passwordNeeded }}</p>
      <label class="block text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.existingRepositoryPassword') }}
        <Input v-model="form.secrets.password" required type="password" autocomplete="off" class="mt-1 w-full" />
      </label>
    </div>

    <!-- Integrity check -->
    <div>
      <p class="text-xs text-base-content/80">{{ t('ui.backups.RepositoryForm.integrityCheck') }}</p>
      <div class="mt-1 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <label class="text-2xs text-base-content/70">{{ t('ui.backups.RepositoryForm.schedule') }}
          <NativeSelect wrapper-class="mt-1" v-model="form.check.every">
            <NativeSelectOption value="off">{{ t('ui.backups.RepositoryForm.off') }}</NativeSelectOption>
            <NativeSelectOption value="daily">{{ t('ui.backups.RepositoryForm.daily') }}</NativeSelectOption>
            <NativeSelectOption value="weekly">{{ t('ui.backups.RepositoryForm.weekly') }}</NativeSelectOption>
            <NativeSelectOption value="monthly">{{ t('ui.backups.RepositoryForm.monthly') }}</NativeSelectOption>
          </NativeSelect>
        </label>
        <label v-if="form.check.every === 'weekly'" class="text-2xs text-base-content/70">{{ t('ui.backups.RepositoryForm.day') }}
          <NativeSelect wrapper-class="mt-1" v-model.number="form.check.weekday">
            <NativeSelectOption v-for="(d, i) in WEEKDAYS" :key="d" :value="i">{{ weekday(i) }}</NativeSelectOption>
          </NativeSelect>
        </label>
        <label v-if="form.check.every === 'monthly'" class="text-2xs text-base-content/70">{{ t('ui.backups.RepositoryForm.dayOfTheMonth') }}
          <Input v-model.number="form.check.day" type="number" min="1" max="28" required class="mt-1 tabular-nums" />
        </label>
        <label v-if="form.check.every !== 'off'" class="text-2xs text-base-content/70">{{ t('ui.backups.RepositoryForm.hour') }}
          <Input v-model.number="form.check.hour" type="number" min="0" max="23" required class="mt-1 tabular-nums" />
        </label>
        <label v-if="form.check.every !== 'off'" class="text-2xs text-base-content/70">{{ t('ui.backups.RepositoryForm.dataReadBack') }}
          <Input v-model.number="form.check.subsetPercent" type="number" min="1" max="100" required class="mt-1 tabular-nums" />
        </label>
      </div>
    </div>

    <p v-if="!repository" class="text-2xs text-base-content/70">{{ t('ui.backups.RepositoryForm.anEmptyLocationGetsA') }}</p>
    <p v-if="error" role="alert" class="status-text text-error"><span class="status-tag">[ERR]</span> {{ error }}</p>
    <div class="flex gap-2">
      <Button size="sm" type="submit">{{ t('ui.backups.RepositoryForm.reviewRepository') }}</Button>
      <Button variant="ghost" size="sm" type="button" @click="emit('cancel')">{{ t('ui.backups.RepositoryForm.cancel') }}</Button>
    </div>

    <PasswordReveal v-if="generated" mode="new" :repository="{ id: form.id, name: form.name.trim() }" :password="generated" @close="emit('saved')" />
  </form>
</template>
