<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, onMounted, ref } from 'vue'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import Modal from '../ui/Modal.vue'
import { trpc } from '../../lib/trpc'
import { applyPlanned } from '../../lib/plan'
import { useToast } from '../../lib/toast'

// Shares of other machines, NFS or SMB, mounted in /mnt or /srv: a standard
// fstab line that never holds the boot when the server is down, optionally
// mounted on first access.
const { t } = useI18n()
const toast = useToast()
type Remote = Awaited<ReturnType<typeof trpc.storage.zfs.remoteMounts.query>>['mounts'][number]
const mounts = ref<Remote[]>([])
async function load() {
  try { mounts.value = (await trpc.storage.zfs.remoteMounts.query()).mounts } catch { mounts.value = [] }
}
onMounted(load)

type Form = { kind: 'nfs' | 'smb'; server: string; share: string; mountPoint: string; readOnly: boolean; automount: boolean; username: string; password: string; domain: string }
const form = ref<Form | null>(null)
function openForm() {
  form.value = { kind: 'smb', server: '', share: '', mountPoint: '/mnt/', readOnly: false, automount: true, username: '', password: '', domain: '' }
}
const SERVER = /^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/
const valid = computed(() => {
  const f = form.value
  if (!f || !SERVER.test(f.server) || !/^\/(mnt|srv)\/[A-Za-z0-9._/-]+$/.test(f.mountPoint)) return false
  return f.kind === 'nfs' ? /^\/[A-Za-z0-9._+/-]*$/.test(f.share) : /^[A-Za-z0-9._$-]+$/.test(f.share) && /^[A-Za-z0-9._@-]+$/.test(f.username)
})
const source = (m: { kind: string; server: string; share: string }) => (m.kind === 'nfs' ? `${m.server}:${m.share}` : `//${m.server}/${m.share}`)

async function submit() {
  const f = form.value
  if (!f) return
  const input: Record<string, unknown> = { kind: f.kind, server: f.server, share: f.share, mountPoint: f.mountPoint, readOnly: f.readOnly, automount: f.automount }
  if (f.kind === 'smb') Object.assign(input, { username: f.username, password: f.password, ...(f.domain ? { domain: f.domain } : {}) })
  try {
    await applyPlanned('mount.remote', input, { title: t('ui.storage.Remote.mountTitle', { source: source(f), mp: f.mountPoint }), actionLabel: t('ui.storage.Remote.mount') })
    form.value = null
    toast.success(t('ui.storage.Remote.mounted', { mp: f.mountPoint }))
    await load()
  } catch (e: any) {
    if (e?.message !== '') toast.error(e?.message ?? t('ui.storage.Zfs.failed'))
  }
}
async function remove(m: Remote) {
  try {
    await applyPlanned('mount.remote.remove', { mountPoint: m.mountPoint }, {
      title: t('ui.storage.Remote.removeTitle', { mp: m.mountPoint }), actionLabel: t('ui.storage.Remote.remove'), notice: t('ui.storage.Remote.removeNotice'),
    })
    await load()
  } catch (e: any) {
    if (e?.message !== '') toast.error(e?.message ?? t('ui.storage.Zfs.failed'))
  }
}
</script>

<template>
  <section>
    <div class="mb-3 flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
      <div class="min-w-0 flex-1 basis-56">
        <h3 class="text-sm font-semibold text-base-content">{{ t('ui.storage.Remote.heading') }}</h3>
        <p class="mt-0.5 text-xs text-base-content/70">{{ t('ui.storage.Remote.subtitle') }}</p>
      </div>
      <Button variant="outline" size="xs" @click="openForm">{{ t('ui.storage.Remote.add') }}</Button>
    </div>
    <Card v-if="!mounts.length" class="block gap-0 py-0 shadow-none px-4 py-6 text-center text-sm text-base-content/70">{{ t('ui.storage.Remote.none') }}</Card>
    <Card v-else class="block gap-0 py-0 shadow-none">
      <ul class="divide-y divide-base-300">
        <li v-for="m in mounts" :key="m.mountPoint" class="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-sm">
          <span class="min-w-0 basis-full @2xl/content:basis-auto @2xl/content:flex-1">
            <span class="block truncate font-mono font-medium text-base-content">{{ m.mountPoint }}</span>
            <span class="block truncate font-mono text-2xs text-base-content/70">{{ source(m) }}<template v-if="m.username"> · {{ m.username }}</template></span>
          </span>
          <span class="rounded-sm bg-base-200 px-1.5 py-0.5 text-2xs font-semibold uppercase text-base-content/80">{{ m.kind === 'nfs' ? 'NFS' : 'SMB' }}</span>
          <span class="text-xs text-base-content/70">{{ m.automount ? t('ui.storage.Remote.onAccess') : m.mounted ? t('ui.storage.Remote.isMounted') : t('ui.storage.Remote.notMounted') }}<template v-if="m.readOnly"> · {{ t('ui.storage.Remote.readOnly') }}</template></span>
          <Button variant="ghost" size="xs" class="ml-auto" @click="remove(m)">{{ t('ui.storage.Remote.remove') }}</Button>
        </li>
      </ul>
    </Card>

    <Modal v-if="form" :label="t('ui.storage.Remote.add')" panel-class="w-full max-w-md" @close="form = null">
      <template #header>
        <div class="min-w-0">
          <h3 class="text-sm font-semibold text-base-content">{{ t('ui.storage.Remote.add') }}</h3>
          <p class="mt-0.5 text-xs text-base-content/70">{{ t('ui.storage.Remote.subtitle') }}</p>
        </div>
      </template>
      <div class="space-y-3 p-5 text-sm">
        <div class="join w-full" role="radiogroup" :aria-label="t('ui.storage.Remote.kind')">
          <input v-model="form.kind" class="join-item btn btn-sm flex-1" type="radio" name="kind" value="smb" aria-label="SMB">
          <input v-model="form.kind" class="join-item btn btn-sm flex-1" type="radio" name="kind" value="nfs" aria-label="NFS">
        </div>
        <label class="block">{{ t('ui.storage.Remote.server') }}
          <Input v-model.trim="form.server" class="mt-1 font-mono" placeholder="nas2.lan" maxlength="253" />
        </label>
        <label class="block">{{ form.kind === 'nfs' ? t('ui.storage.Remote.export') : t('ui.storage.Remote.share') }}
          <Input v-model.trim="form.share" class="mt-1 font-mono" :placeholder="form.kind === 'nfs' ? '/srv/export' : 'media'" maxlength="200" />
        </label>
        <template v-if="form.kind === 'smb'">
          <div class="grid grid-cols-2 gap-2">
            <label class="block">{{ t('ui.storage.Remote.user') }}<Input v-model.trim="form.username" class="mt-1" autocomplete="off" maxlength="64" /></label>
            <label class="block">{{ t('ui.storage.Remote.password') }}<Input v-model="form.password" type="password" class="mt-1" autocomplete="new-password" maxlength="256" /></label>
          </div>
          <label class="block">{{ t('ui.storage.Remote.domain') }}<Input v-model.trim="form.domain" class="mt-1" placeholder="WORKGROUP" maxlength="64" /></label>
        </template>
        <label class="block">{{ t('ui.storage.Remote.mountPoint') }}
          <Input v-model.trim="form.mountPoint" class="mt-1 font-mono" maxlength="200" />
        </label>
        <label class="flex items-start gap-2"><input v-model="form.automount" type="checkbox" class="checkbox checkbox-sm mt-0.5">
          <span>{{ t('ui.storage.Remote.automount') }}<span class="block text-xs text-base-content/70">{{ t('ui.storage.Remote.automountHint') }}</span></span></label>
        <label class="flex items-center gap-2"><input v-model="form.readOnly" type="checkbox" class="checkbox checkbox-sm">{{ t('ui.storage.Remote.readOnlyOption') }}</label>
        <div class="flex justify-end gap-2 pt-1">
          <Button variant="outline" @click="form = null">{{ t('ui.storage.PhysicalDisksSection.cancel') }}</Button>
          <Button :disabled="!valid" @click="submit">{{ t('ui.storage.ZfsCreate.review') }}</Button>
        </div>
      </div>
    </Modal>
  </section>
</template>
