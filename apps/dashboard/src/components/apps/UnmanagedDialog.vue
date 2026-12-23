<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import LoadingSpinner from '../ui/LoadingSpinner.vue'
import Modal from '../ui/Modal.vue'
import AppTile from '../store/AppTile.vue'
import { trpc } from '../../lib/trpc'
import { useConfirm } from '../../lib/confirm'
import { useToast } from '../../lib/toast'
import { byProject, canImport, loadUnmanaged, publishedPorts, unmanaged, unmanagedError, type UnmanagedContainer } from '../../lib/unmanaged-containers'

// The containers HSI did not create, to look at and to adopt.
const emit = defineEmits<{ close: []; imported: [] }>()
const { t } = useI18n()
const toast = useToast()
const { confirm } = useConfirm()

const importing = ref<string | null>(null)
const groups = computed(() => byProject(unmanaged.value))
onMounted(loadUnmanaged)

async function importContainer(c: UnmanagedContainer) {
  const message = [t('unmanaged.confirm'), c.composeProject ? t('unmanaged.confirmProject', { project: c.composeProject }) : ''].filter(Boolean).join('\n\n')
  if (!await confirm(message, { title: t('unmanaged.confirmTitle', { name: c.name }), confirmLabel: t('unmanaged.import') })) return
  importing.value = c.name
  try {
    await trpc.container.app.importContainer.mutate({
      name: c.name,
      image: c.image,
      ports: c.ports.map(p => ({ hostPort: p.hostPort, containerPort: p.containerPort, protocol: p.protocol === 'udp' ? 'udp' as const : 'tcp' as const })),
      volumes: c.volumes.map(v => ({ type: v.type === 'named' ? 'named' as const : 'bind' as const, source: v.source, target: v.target })),
      networkNames: c.networkNames,
      labels: Object.entries(c.labels).filter(([k]) => !k.startsWith('com.docker.')).map(([key, value]) => ({ key, value })),
      envs: [],
    })
    unmanaged.value = unmanaged.value.filter(x => x.name !== c.name)
    toast.success(t('unmanaged.imported', { name: c.name }))
    emit('imported')
  } catch (e) {
    toast.error((e as Error)?.message || t('unmanaged.importFailed'))
  } finally {
    importing.value = null
  }
}
</script>

<template>
  <Modal panel-class="w-full max-w-2xl" @close="emit('close')">
    <template #header>
      <h3 class="text-sm font-semibold text-base-content">{{ t('unmanaged.title') }}</h3>
    </template>

    <div class="grid grid-cols-1 gap-5 p-4 sm:p-6">
      <p class="text-sm text-base-content/70">{{ t('unmanaged.intro') }}</p>

      <Alert v-if="unmanagedError" variant="destructive" role="alert"><AlertDescription>{{ t('unmanaged.loadFailed') }} {{ unmanagedError }}</AlertDescription></Alert>
      <p v-else-if="!unmanaged.length" class="py-8 text-center text-sm text-base-content/70">{{ t('unmanaged.none') }}</p>

      <section v-for="g in groups" :key="g.project ?? ''" :aria-label="g.project ?? t('unmanaged.title')">
        <h4 v-if="g.project" class="mb-2 text-xs text-base-content/70">{{ t('unmanaged.project') }} <span class="font-mono text-base-content">{{ g.project }}</span></h4>
        <ul class="divide-y divide-base-300 overflow-hidden rounded-box border border-base-300">
          <li v-for="c in g.containers" :key="c.name" class="flex items-center gap-3.5 px-4 py-3">
            <span class="relative shrink-0">
              <AppTile :name="c.name" />
              <span :class="['absolute -right-0.5 -bottom-0.5 size-3 rounded-full ring-2 ring-base-100', c.status === 'running' ? 'bg-success' : 'bg-base-content/50']" aria-hidden="true" />
            </span>
            <div class="min-w-0 flex-1">
              <p class="truncate font-mono text-sm font-medium text-base-content" :title="c.name">{{ c.name }}</p>
              <p class="mt-0.5 truncate font-mono text-2xs text-base-content/70" :title="c.image">{{ c.image }}</p>
              <p class="mt-0.5 text-xs text-base-content/70">
                {{ c.status === 'running' ? t('unmanaged.running') : t('unmanaged.stopped') }}<template v-if="publishedPorts(c.ports)"> · {{ t('unmanaged.ports') }} <span class="tabular-nums">{{ publishedPorts(c.ports) }}</span></template>
                <template v-if="!canImport(c.name)"> · {{ t('unmanaged.badName') }}</template>
              </p>
            </div>
            <Button variant="secondary" size="sm" class="min-w-20 shrink-0" :disabled="!!importing || !canImport(c.name)" :aria-label="t('unmanaged.importNamed', { name: c.name })" @click="importContainer(c)">
              <LoadingSpinner v-if="importing === c.name" />{{ t('unmanaged.import') }}
            </Button>
          </li>
        </ul>
      </section>
    </div>
  </Modal>
</template>
