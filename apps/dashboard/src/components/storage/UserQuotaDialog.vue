<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, onMounted, ref } from 'vue'
import Modal from '../ui/Modal.vue'
import LoadingState from '../ui/LoadingState.vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { trpc } from '../../lib/trpc'
import { applyPlanned } from '../../lib/plan'
import { formatBytes } from '../../lib/file-details'

// Each account's own quota on a ZFS dataset (userquota@) or on an ext4/XFS
// volume with quotas on (setquota): what it uses there, and the most it may.
// Files count for the account that owns them.
const props = defineProps<{ dataset?: string; mountpoint?: string }>()
const target = computed(() => props.dataset ?? props.mountpoint ?? '')
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()

type Row = { user: string; used: number; quota: number; edit: string }
const rows = ref<Row[]>([])
const loading = ref(true)
const error = ref('')
const busy = ref('')

const GIB = 1024 ** 3

async function load() {
  loading.value = true
  try {
    const [space, accounts] = await Promise.all([
      props.dataset ? trpc.storage.zfs.userspace.query({ dataset: props.dataset })
      : trpc.storage.zfs.volumeQuotas.query({ mountpoint: props.mountpoint! }),
      trpc.user.list.query().catch(() => [] as Array<{ username: string }>),
    ])
    const byUser = new Map(space.users.map(u => [u.user, u]))
    // HSI's accounts, then any other owner of files here (root, an app's user).
    const names = [...new Set([...accounts.map(a => a.username), ...space.users.map(u => u.user)])]
    rows.value = names.map(user => {
      const u = byUser.get(user)
      return { user, used: u?.used ?? 0, quota: u?.quota ?? 0, edit: u?.quota ? String(+(u.quota / GIB).toFixed(2)) : '' }
    })
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally { loading.value = false }
}
onMounted(load)

const changed = (r: Row) => (r.edit.trim() === '' ? 0 : Math.round(Number(r.edit) * GIB)) !== r.quota
const invalid = (r: Row) => r.edit.trim() !== '' && !(Number(r.edit) > 0)

async function save(r: Row) {
  error.value = ''
  busy.value = r.user
  const bytes = r.edit.trim() === '' ? 0 : Math.round(Number(r.edit) * GIB)
  try {
    const [op, input] = props.dataset ? ['zfs.userquota', { dataset: props.dataset }] as const : ['volume.userquota', { mountpoint: props.mountpoint }] as const
    await applyPlanned(op, { ...input, user: r.user, bytes }, {
      title: t('storage.userQuota.planTitle', { user: r.user, dataset: target.value }), actionLabel: t('storage.userQuota.apply'),
    })
    await load()
  } catch (e) {
    if (e instanceof Error && e.message) error.value = e.message
  } finally { busy.value = '' }
}

const title = computed(() => t('storage.userQuota.title', { dataset: target.value }))
</script>

<template>
  <Modal :label="title" panel-class="w-full max-w-xl" @close="emit('close')">
    <template #header>
      <div class="min-w-0">
        <h3 class="text-sm font-semibold text-base-content">{{ title }}</h3>
        <p class="mt-0.5 text-xs text-base-content/70">{{ t('storage.userQuota.hint') }}</p>
      </div>
    </template>
    <div class="max-h-[60vh] overflow-y-auto p-2">
      <LoadingState v-if="loading" variant="block" />
      <ul v-else class="divide-y divide-base-300">
        <li v-for="r in rows" :key="r.user" class="flex flex-wrap items-center gap-x-3 gap-y-1 px-2 py-2 text-sm">
          <span class="min-w-0 flex-1 truncate font-mono">{{ r.user }}</span>
          <span class="text-xs text-base-content/70 tabular-nums">{{ t('storage.userQuota.uses', { used: formatBytes(r.used) }) }}</span>
          <label class="flex items-center gap-1.5 text-xs text-base-content/70">
            <span class="sr-only">{{ t('storage.userQuota.limitFor', { user: r.user }) }}</span>
            <Input v-model="r.edit" inputmode="decimal" :placeholder="t('storage.userQuota.none')" :aria-invalid="invalid(r)" class="h-8 w-24 text-right tabular-nums" />
            GiB
          </label>
          <Button size="xs" variant="outline" :disabled="!changed(r) || invalid(r) || busy === r.user" @click="save(r)">{{ t('storage.userQuota.apply') }}</Button>
        </li>
      </ul>
      <p v-if="error" role="alert" class="p-2 status-text text-error"><span class="status-tag">[ERR]</span> {{ error }}</p>
    </div>
  </Modal>
</template>
