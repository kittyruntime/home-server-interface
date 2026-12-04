<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import Modal from '../ui/Modal.vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Checkbox } from '@/components/ui/checkbox'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { trpc } from '../../lib/trpc'
import { applyPlanned } from '../../lib/plan'
import { useToast } from '../../lib/toast'
import { DiscIcon } from '@lucide/vue'
import IsoPicker from './IsoPicker.vue'
import { SYSTEM_IMAGES, createInput, defaultForm, isoStartDir, validateCreate, type VmCaps, type VmFormProblem, type VmList } from '../../lib/vms'
import { fmtBytes } from '../storage/store'

// Create a VM: the form, then the plan's review (vm.create).
const props = defineProps<{ caps: VmCaps | null; host: VmList['host']; network: VmList['network']; taken: string[] }>()
const emit = defineEmits<{ close: []; created: [name: string] }>()
const { t } = useI18n()
const toast = useToast()

const form = ref(defaultForm())
const tried = ref(false)
const busy = ref(false)
const err = ref('')

const isos = ref<string[] | null>(null)
const virtio = ref(true)
// A recent desktop OS needs UEFI with Secure Boot and a TPM: what is missing, or ''.
const desktopMissing = computed(() => {
  const c = props.caps?.caps
  if (!c) return ''
  return !c.uefi || !c.secureBoot ? 'ovmf' : !c.tpm ? 'swtpm' : ''
})
const system = ref<{ path: string; free: number } | null>(null)
const picking = ref(false)
type Volume = Awaited<ReturnType<typeof trpc.storage.volumes.overview.query>>['volumes'][number]
const volumes = ref<Volume[]>([])

onMounted(async () => {
  const [i, o] = await Promise.allSettled([trpc.vm.isos.query(), trpc.storage.volumes.overview.query()])
  if (i.status === 'fulfilled') {
    isos.value = i.value.isos
    virtio.value = i.value.virtio
    system.value = i.value.system
    if (i.value.isos.length === 1) form.value.iso = i.value.isos[0]!
  } else {
    isos.value = []
  }
  if (o.status === 'fulfilled') {
    // The system's own filesystem is offered as the system disk below.
    volumes.value = o.value.volumes.filter(v => v.state === 'mounted' && v.mountPoint && v.mountPoint !== '/')
      .sort((a, b) => (b.space?.free ?? 0) - (a.space?.free ?? 0))
  }
  // A server with no data volume keeps VM disks on its system disk.
  form.value.mountPoint = volumes.value[0]?.mountPoint ?? SYSTEM_IMAGES
})

const problems = computed(() => validateCreate(form.value, props.host, props.taken))
const shown = (p: VmFormProblem) => tried.value && problems.value.includes(p)
const problemText = (p: VmFormProblem) => t(`vmCreate.problem.${p}`, {
  max: p === 'cpus' ? props.host.cpus : Math.floor(props.host.memoryMiB / 1024),
})

const isoName = (p: string) => p.slice(p.lastIndexOf('/') + 1)
const isoDir = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/'

async function review() {
  tried.value = true
  err.value = ''
  if (problems.value.length) return
  busy.value = true
  try {
    await applyPlanned('vm.create', createInput(form.value), {
      domain: 'storage', title: t('vmCreate.planTitle', { name: form.value.name }), actionLabel: t('vmCreate.planAction'),
    })
    toast.success(t('vmCreate.created', { name: form.value.name }))
    emit('created', form.value.name)
    emit('close')
  } catch (e) {
    if (e instanceof Error && e.message) err.value = e.message
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Modal :label="t('vmCreate.title')" panel-class="w-full max-w-lg" :show-close="false" :prevent-close="busy" @close="emit('close')">
    <div class="border-b border-base-300 px-5 py-4">
      <h3 class="font-semibold text-base-content">{{ t('vmCreate.title') }}</h3>
    </div>
    <form novalidate @submit.prevent="review">
      <div class="max-h-[65vh] space-y-5 overflow-y-auto p-5">
        <div>
          <label class="text-xs font-medium text-base-content" for="vm-name">{{ t('vmCreate.name') }}</label>
          <Input id="vm-name" v-model.trim="form.name" class="mt-1 font-mono" maxlength="40" autocomplete="off" :aria-invalid="shown('name') || shown('nameTaken')" />
          <p v-if="shown('name') || shown('nameTaken')" class="mt-1 text-xs text-error">{{ problemText(shown('name') ? 'name' : 'nameTaken') }}</p>
          <p v-else class="mt-1 text-2xs text-base-content/70">{{ t('vmCreate.nameHint') }}</p>
        </div>

        <div>
          <span class="text-xs font-medium text-base-content">{{ t('vmCreate.iso') }}</span>
          <div class="mt-1 flex items-center gap-3 rounded-lg border px-3 py-2.5" :class="shown('iso') ? 'border-error' : 'border-base-300'">
            <DiscIcon class="size-4 shrink-0" :class="form.iso ? 'text-info' : 'text-base-content/50'" aria-hidden="true" />
            <span v-if="form.iso" class="min-w-0 flex-1">
              <span class="block truncate text-sm font-medium text-base-content">{{ isoName(form.iso) }}</span>
              <span class="block truncate font-mono text-2xs text-base-content/70">{{ isoDir(form.iso) }}</span>
            </span>
            <span v-else class="min-w-0 flex-1 text-sm text-base-content/70">{{ t('vmCreate.noIso') }}</span>
            <Button type="button" variant="outline" size="sm" @click="picking = true">{{ form.iso ? t('vmCreate.change') : t('vmCreate.browse') }}</Button>
          </div>
          <div v-if="isos && isos.length > 1 || (isos?.length === 1 && form.iso !== isos[0])" class="mt-2">
            <p class="text-2xs text-base-content/70">{{ t('vmCreate.found') }}</p>
            <div class="mt-1 flex flex-wrap gap-1.5">
              <button v-for="p in isos.slice(0, 6)" :key="p" type="button" :title="p"
                class="max-w-full truncate rounded-full border px-2.5 py-1 text-2xs"
                :class="form.iso === p ? 'border-primary bg-primary/10 text-base-content' : 'border-base-300 text-base-content/80 hover:bg-base-200'"
                @click="form.iso = p">{{ isoName(p) }}</button>
            </div>
          </div>
          <p v-if="shown('iso')" class="mt-1 text-xs text-error">{{ problemText('iso') }}</p>
        </div>

        <label class="flex items-start gap-3 rounded-lg border border-base-300 px-3 py-2.5" :class="desktopMissing ? 'opacity-80' : 'cursor-pointer'">
          <Switch class="mt-0.5" v-model="form.desktop" :disabled="!!desktopMissing" />
          <span class="min-w-0">
            <span class="block text-sm font-medium text-base-content">{{ t('vmCreate.desktop') }}</span>
            <span class="block text-2xs text-base-content/70">{{ t('vmCreate.desktopHint') }}</span>
            <span v-if="desktopMissing" class="mt-1 block text-2xs text-warning">{{ t(`vmSupport.hint.${desktopMissing}`) }}</span>
            <span v-else-if="form.desktop && !virtio" class="mt-1 block text-2xs text-warning">{{ t('vmCreate.virtioMissing') }}</span>
          </span>
        </label>

        <div class="grid grid-cols-3 gap-3">
          <div>
            <label class="text-xs font-medium text-base-content" for="vm-cpus">{{ t('vmCreate.cpus') }}</label>
            <Input id="vm-cpus" v-model.number="form.cpus" type="number" min="1" :max="host.cpus" class="mt-1 tabular-nums" :aria-invalid="shown('cpus')" />
          </div>
          <div>
            <label class="text-xs font-medium text-base-content" for="vm-mem">{{ t('vmCreate.memory') }}</label>
            <Input id="vm-mem" v-model.number="form.memoryGiB" type="number" min="0.5" step="0.5" class="mt-1 tabular-nums" :aria-invalid="shown('memory')" />
          </div>
          <div>
            <label class="text-xs font-medium text-base-content" for="vm-disk">{{ t('vmCreate.disk') }}</label>
            <Input id="vm-disk" v-model.number="form.diskGiB" type="number" min="1" class="mt-1 tabular-nums" :aria-invalid="shown('disk')" />
          </div>
          <p v-for="p in (['cpus', 'memory', 'disk'] as const).filter(shown)" :key="p" class="col-span-3 -mt-1 text-xs text-error">{{ problemText(p) }}</p>
          <p v-if="!shown('disk')" class="col-span-3 -mt-1.5 text-2xs text-base-content/70">{{ t('vmCreate.diskHint') }}</p>
        </div>

        <div>
          <label class="text-xs font-medium text-base-content" for="vm-volume">{{ t('vmCreate.volume') }}</label>
          <NativeSelect id="vm-volume" v-model="form.mountPoint" wrapper-class="mt-1 w-full">
            <NativeSelectOption v-for="v in volumes" :key="v.id" :value="v.mountPoint!">
              {{ t('vmCreate.volumeFree', { name: v.name, free: v.space ? fmtBytes(v.space.free) : '?' }) }}
            </NativeSelectOption>
            <NativeSelectOption :value="SYSTEM_IMAGES">
              {{ t('vmCreate.systemDisk', { free: system ? fmtBytes(system.free) : '?' }) }}
            </NativeSelectOption>
          </NativeSelect>
          <p v-if="form.mountPoint === SYSTEM_IMAGES" class="mt-1 text-2xs text-base-content/70">{{ t('vmCreate.systemDiskHint') }}</p>
          <p v-if="shown('volume')" class="mt-1 text-xs text-error">{{ problemText('volume') }}</p>
        </div>

        <fieldset>
          <legend class="text-xs font-medium text-base-content">{{ t('vmCreate.network') }}</legend>
          <RadioGroup v-model="form.network" class="mt-1.5 gap-2">
            <label v-for="n in (['local', 'nat'] as const)" :key="n" class="flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2"
              :class="form.network === n ? 'border-primary' : 'border-base-300'">
              <RadioGroupItem :value="n" class="mt-0.5" />
              <span class="min-w-0">
                <span class="block text-sm text-base-content">{{ t(`vmCreate.${n}`) }}</span>
                <span class="block text-2xs text-base-content/70">{{ t(`vmCreate.${n}Hint`) }}</span>
                <span v-if="n === 'local' && form.network === 'local' && !network.bridge" class="mt-1 block text-2xs text-base-content/70">{{ t('vmCreate.localMacvtap') }}</span>
              </span>
            </label>
          </RadioGroup>
          <label class="mt-2 flex cursor-pointer items-start gap-2.5 px-1 py-1">
            <Checkbox v-model="form.internal" class="mt-0.5" />
            <span class="min-w-0">
              <span class="block text-sm text-base-content">{{ t('vmCreate.internal') }}</span>
              <span class="block text-2xs text-base-content/70">{{ t('vmCreate.internalHint') }}</span>
            </span>
          </label>
        </fieldset>

      </div>
      <div class="space-y-3 border-t border-base-300 px-5 py-4">
        <p v-if="err" role="alert" class="status-text text-error"><span class="status-tag">[ERR]</span> {{ err }}</p>
        <div class="flex gap-2">
          <Button type="button" variant="outline" class="flex-1 justify-center" :disabled="busy" @click="emit('close')">{{ t('vmCreate.cancel') }}</Button>
          <Button type="submit" class="flex-1 justify-center" :disabled="busy">{{ t('vmCreate.review') }}</Button>
        </div>
      </div>
    </form>
    <IsoPicker v-if="picking" :start="isoStartDir(form.iso, isos ?? [])" @close="picking = false" @choose="p => { form.iso = p; picking = false }" />
  </Modal>
</template>
