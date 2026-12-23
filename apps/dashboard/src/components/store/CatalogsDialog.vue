<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { PlusIcon, StoreIcon, Trash2Icon } from '@lucide/vue'
import Modal from '../ui/Modal.vue'
import BusyLabel from '../ui/BusyLabel.vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { trpc } from '../../lib/trpc'
import { catalogError } from '../../lib/catalog-error'
import { useConfirm } from '../../lib/confirm'
import { useToast } from '../../lib/toast'

// Where the App Store's apps come from: HSI's catalog, always there, and the
// ones added here. The server reads a new one before it keeps it.
type Source = Awaited<ReturnType<typeof trpc.catalog.refresh.mutate>>
type Other = Source['others'][number]
const props = defineProps<{ source: Source }>()
const emit = defineEmits<{ close: []; changed: [] }>()
const { t } = useI18n()
const toast = useToast()
const { confirm } = useConfirm()

const others = ref<Other[]>(props.source.others)
const adding = ref(props.source.others.length === 0)
const form = ref({ name: '', url: '', publicKey: '' })
const busy = ref(false)
const error = ref('')
const ready = computed(() => !!form.value.name.trim() && !!form.value.url.trim())
const host = (url: string) => { try { const u = new URL(url); return u.host === 'github.com' ? u.pathname.split('/').slice(1, 3).join('/') : u.host } catch { return url } }
const message = (e: unknown) => catalogError(e instanceof Error ? e.message : String(e))

async function add() {
  if (!ready.value || busy.value) return
  busy.value = true
  error.value = ''
  // A bare "apps.example.com" is meant as https.
  const url = form.value.url.trim()
  try {
    others.value = await trpc.catalog.addCatalog.mutate({ ...form.value, url: /^[a-z]+:\/\//i.test(url) ? url : `https://${url}` })
    toast.success(t('catalogs.added', { name: form.value.name.trim() }))
    form.value = { name: '', url: '', publicKey: '' }
    adding.value = false
    emit('changed')
  } catch (e) { error.value = message(e) } finally { busy.value = false }
}

async function remove(c: Other) {
  if (!await confirm(t('catalogs.removeConfirm', { name: c.name }), { confirmLabel: t('catalogs.remove'), danger: true })) return
  try {
    others.value = await trpc.catalog.removeCatalog.mutate({ id: c.id })
    emit('changed')
  } catch (e) { toast.error(message(e)) }
}
</script>

<template>
  <Modal :label="t('catalogs.title')" panel-class="w-full max-w-lg" :prevent-close="busy" @close="emit('close')">
    <template #header><h2 class="text-base font-semibold text-base-content">{{ t('catalogs.title') }}</h2></template>
    <div class="max-h-[70vh] space-y-5 overflow-y-auto p-5">
      <ul class="divide-y divide-base-300 rounded-box border border-base-300">
        <li class="flex items-center gap-3 px-4 py-3">
          <StoreIcon class="size-4 shrink-0 text-base-content/60" aria-hidden="true" />
          <div class="min-w-0 flex-1">
            <p class="text-sm font-medium text-base-content">{{ t('catalogs.public') }}</p>
            <p v-if="source.error" class="text-xs text-warning">{{ catalogError(source.error) }}</p>
            <p v-else class="text-xs text-base-content/70">{{ t('catalogs.apps', { n: source.apps }, source.apps) }}</p>
          </div>
        </li>
        <li v-for="c in others" :key="c.id" class="flex items-center gap-3 px-4 py-3">
          <StoreIcon class="size-4 shrink-0 text-base-content/60" aria-hidden="true" />
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm font-medium text-base-content">{{ c.name }}</p>
            <p class="truncate text-xs text-base-content/70" :title="c.url">{{ host(c.url) }} · {{ t('catalogs.apps', { n: c.apps }, c.apps) }}<template v-if="!c.signed"> · {{ t('catalogs.unsigned') }}</template></p>
            <p v-if="c.error" class="text-xs text-warning">{{ catalogError(c.error) }}</p>
          </div>
          <Button variant="ghost" size="icon-sm" class="touch-target shrink-0 text-base-content/70" :aria-label="t('catalogs.removeNamed', { name: c.name })" @click="remove(c)"><Trash2Icon /></Button>
        </li>
      </ul>

      <Button v-if="!adding" variant="outline" size="sm" @click="adding = true"><PlusIcon aria-hidden="true" />{{ t('catalogs.add') }}</Button>
      <form v-else class="space-y-4" novalidate @submit.prevent="add">
        <div>
          <h3 class="text-sm font-semibold text-base-content">{{ t('catalogs.add') }}</h3>
          <p class="mt-0.5 text-xs text-base-content/70">{{ t('catalogs.trust') }}</p>
        </div>
        <div>
          <label for="catalog-name" class="mb-1.5 block text-sm font-medium">{{ t('catalogs.name') }}</label>
          <Input id="catalog-name" v-model="form.name" maxlength="40" autocomplete="off" />
        </div>
        <div>
          <label for="catalog-url" class="mb-1.5 block text-sm font-medium">{{ t('catalogs.url') }}</label>
          <Input id="catalog-url" v-model="form.url" type="url" inputmode="url" class="font-mono" placeholder="https://github.com/me/my-apps" autocomplete="off" spellcheck="false" aria-describedby="catalog-url-hint" />
          <p id="catalog-url-hint" class="mt-1 text-xs text-base-content/70">{{ t('catalogs.urlHint') }}</p>
        </div>
        <div>
          <label for="catalog-key" class="mb-1.5 block text-sm font-medium">{{ t('catalogs.key') }}</label>
          <Textarea id="catalog-key" v-model="form.publicKey" rows="2" class="font-mono text-xs" spellcheck="false" aria-describedby="catalog-key-hint" />
          <p id="catalog-key-hint" class="mt-1 text-xs text-base-content/70">{{ t('catalogs.keyHint') }}</p>
        </div>
        <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
        <div class="flex gap-2">
          <Button type="submit" size="sm" :disabled="!ready || busy"><BusyLabel :busy="busy">{{ t('catalogs.addButton') }}</BusyLabel></Button>
          <Button v-if="others.length" type="button" variant="ghost" size="sm" :disabled="busy" @click="adding = false; error = ''">{{ t('catalogs.cancel') }}</Button>
        </div>
      </form>
    </div>
  </Modal>
</template>
