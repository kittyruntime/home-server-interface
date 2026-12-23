<script setup lang="ts">
import TermHelp from './TermHelp.vue'
import { useI18n } from 'vue-i18n'
import { Progress } from '@/components/ui/progress'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Checkbox } from '@/components/ui/checkbox'
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { trpc } from '../../lib/trpc'
import { useAuth } from '../../lib/auth'
import { applyPlanned } from '../../lib/plan'
import { useStorageData, fmtBytes, type BlockDev } from './store'
import { isFreeDisk } from './device-state'
import { possibleLevels, usableBytes, tolerance, proposeName, mountFor, levelsHint, type Level } from './volume-wizard'
import type { StorageLocation, StorageSection } from '../../lib/storage-nav'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Slider } from '@/components/ui/slider'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'

const { t } = useI18n()

// Create volume (#40): free disks to a mounted, owned, optionally shared
// volume, through one reviewed plan. The step on the left, the volume as it
// will be on the right (mockup C).

const props = defineProps<{ disks?: string[] }>()
const emit = defineEmits<{
  navigate: [target: StorageSection | StorageLocation]
  dirty: [dirty: boolean]
}>()

const { isAdmin } = useAuth()
const { devices, lvmVGs, loaded } = useStorageData()

const STEPS = [t('texts.disks'), t('texts.redundancy'), t('texts.layout'), t('texts.filesystem'), t('texts.mountPoint'), t('texts.access'), t('texts.review')] as const
const step = ref(0)

const freeDisks = computed(() => devices.value.filter(d => isFreeDisk(d)))
const labels = ref<Record<string, string>>({})
const mountPoints = ref<string[]>([])
const users = ref<Array<{ id: string; username: string; displayName: string | null }>>([])

const s = reactive({
  disks: new Set<string>(props.disks ?? []),
  level: 'raid1' as Level,
  name: 'data',
  vg: 'data',
  lv: 'data',
  advanced: false,
  lvPercent: 100,
  label: 'data',
  mountpoint: '/srv/data',
  mountEdited: false,
  access: 'shared' as 'shared' | 'user' | 'keep',
  ownerUserId: '',
  createPlace: true,
  placeName: 'data',
  share: false,
  smbName: 'data',
  // LUKS2 on the logical volume: a passphrase typed twice, its key kept or not.
  encrypt: false,
  passphrase: '',
  confirm: '',
  keepKey: false,
})

onMounted(async () => {
  trpc.storage.diskLabels.list.query()
    .then(ls => { labels.value = Object.fromEntries(ls.map(l => [l.serial, l.label])) }).catch(() => {})
  trpc.storage.volumes.overview.query()
    .then(o => { mountPoints.value = o.volumes.map(v => v.mountPoint ?? v.expectedMountPoint ?? '').filter(Boolean) }).catch(() => {})
    .finally(() => setName(proposeName(lvmVGs.value.map(v => v.name), mountPoints.value)))
  if (isAdmin.value) trpc.user.list.query().then(u => { users.value = u as typeof users.value }).catch(() => {})
})

// Keep only disks that are still free once the list is known.
watch([loaded, freeDisks], () => {
  if (!loaded.value) return
  const ok = new Set(freeDisks.value.map(d => d.name))
  const gone = [...s.disks].filter(n => !ok.has(n))
  if (!gone.length) return
  s.disks = new Set([...s.disks].filter(n => ok.has(n)))
  notice.value = t('uis.storage.CreateVolumeWizard.noLongerFreeAndLeft', { p0: gone.join(', '), p1: gone.length === 1 ? 'is' : 'are' })
})
// Something changed the choices behind the admin's back: say so.
const notice = ref('')

function setName(n: string) {
  s.name = n; s.vg = n; s.lv = n; s.label = n.slice(0, 16)
  if (!s.mountEdited) s.mountpoint = mountFor(n)
  s.placeName = n; s.smbName = n
}

function toggleDisk(name: string) {
  notice.value = ''
  const next = new Set(s.disks)
  if (next.has(name)) next.delete(name)
  else next.add(name)
  s.disks = next
}

const chosen = computed(() => freeDisks.value.filter(d => s.disks.has(d.name)))
const levels = computed(() => possibleLevels(chosen.value.length))
// Until the admin picks a level, follow the most redundant one possible.
const levelPicked = ref(false)
const usable = computed(() => Math.floor(usableBytes(s.level, chosen.value.map(d => d.size)) * s.lvPercent / 100))
const tolerates = computed(() => tolerance(s.level, chosen.value.length))

const LEVEL_TEXT: Record<Level, { title: string; text: string }> = {
  raid1:  { title: t('uis.storage.CreateVolumeWizard.mirror'), text: t('uis.storage.CreateVolumeWizard.everyDiskHoldsAFull') },
  raid5:  { title: t('uis.storage.CreateVolumeWizard.raid5'), text: t('uis.storage.CreateVolumeWizard.dataAndParitySpreadOver') },
  raid6:  { title: t('uis.storage.CreateVolumeWizard.raid6'), text: t('uis.storage.CreateVolumeWizard.dataAndDoubleParitySpread') },
  raid10: { title: t('uis.storage.CreateVolumeWizard.raid10'), text: t('uis.storage.CreateVolumeWizard.mirroredPairsStripedTogether') },
  none:   { title: t('uis.storage.CreateVolumeWizard.noRedundancy'), text: t('uis.storage.CreateVolumeWizard.allTheSpaceIsUsable') },
}
watch(levels, ls => {
  if (levelPicked.value && !ls.includes(s.level)) {
    notice.value = t('texts.needsMoreDisksTheRedundancyIsNow', { p0: LEVEL_TEXT[s.level].title, p1: LEVEL_TEXT[ls[0] ?? 'none'].title })
    levelPicked.value = false
  }
  if (!levelPicked.value) s.level = ls[0] ?? 'none'
}, { immediate: true })
function levelLine(l: Level): string {
  const failures = tolerance(l, chosen.value.length)
  const usable = t('texts.usableAmount', { p0: fmtBytes(usableBytes(l, chosen.value.map(d => d.size))) })
  return failures ? `${t('texts.survives', { n: failures }, failures)} ${usable}` : usable
}

const SYSTEM = ['/', '/boot', '/boot/efi', '/usr', '/var', '/home', '/tmp', '/etc', '/proc', '/sys', '/dev', '/efi']
const mountError = computed(() => {
  const mp = s.mountpoint.trim()
  if (!mp.startsWith('/') || mp.length < 2) return t('uis.storage.CreateVolumeWizard.anAbsoluteFolderForExample')
  if (/[\s#]/.test(mp) || mp.includes('..')) return t('uis.storage.CreateVolumeWizard.noSpacesOrInThe')
  if (SYSTEM.includes(mp.replace(/\/$/, ''))) return t('uis.storage.CreateVolumeWizard.thisIsASystemFolder')
  if (mountPoints.value.includes(mp)) return t('uis.storage.CreateVolumeWizard.anotherVolumeUsesThisFolder')
  return ''
})
const NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,30}$/
const canNext = computed(() => {
  switch (step.value) {
    case 0: return chosen.value.length > 0
    case 1: return levels.value.includes(s.level)
    case 2: return NAME.test(s.vg) && NAME.test(s.lv) && !lvmVGs.value.some(v => v.name === s.vg) && s.lvPercent >= 1 && s.lvPercent <= 100
    case 3: return /^[A-Za-z0-9_.-]{1,16}$/.test(s.label) && (!s.encrypt || (s.passphrase.length >= 8 && s.passphrase === s.confirm))
    case 4: return !mountError.value
    case 5: return (s.access !== 'user' || !!s.ownerUserId) && (!s.createPlace || !isAdmin.value || !!s.placeName.trim())
    default: return true
  }
})

// Anything chosen makes leaving ask first, until the volume is created.
const done = ref(false)
watch(() => [s.disks.size, step.value], () => emit('dirty', !done.value && (s.disks.size > 0 || step.value > 0)), { immediate: true })
onBeforeUnmount(() => emit('dirty', false))

function input() {
  const place = isAdmin.value && s.createPlace ? { name: s.placeName.trim() } : undefined
  return {
    volume: {
      disks: chosen.value.map(d => d.name), redundancy: s.level, vg: s.vg, lv: s.lv, lvPercent: s.lvPercent,
      label: s.label, mountpoint: s.mountpoint.trim(), access: s.access,
      ...(s.access === 'user' ? { ownerUserId: s.ownerUserId } : {}),
      ...(s.encrypt ? { passphrase: s.passphrase, keepKey: s.keepKey } : {}),
    },
    ...(place ? { place } : {}),
    ...(place && s.share ? { share: { smbName: s.smbName || undefined } } : {}),
  }
}

const error = ref('')
async function create() {
  error.value = ''
  try {
    await applyPlanned('volume.create', input(), {
      domain: 'volume', title: t('uis.storage.CreateVolumeWizard.createTheVolume', { p0: s.name }), actionLabel: t('uis.storage.CreateVolumeWizard.createVolume'), danger: true,
    })
    done.value = true
    emit('dirty', false)
    const o = await trpc.storage.volumes.overview.query()
    const v = o.volumes.find(x => x.mountPoint === s.mountpoint.trim())
    emit('navigate', v ? { kind: 'volume', id: v.id } : 'volumes')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
    // A run that failed part way may have erased the disks already: the
    // wizard's choices no longer describe the host, so it is not run again.
    if (error.value) { done.value = true; emit('dirty', false) }
  }
}

function diskLabel(d: BlockDev): string {
  return (d.serial && labels.value[d.serial]) || ''
}
</script>

<template>
  <div class="max-w-4xl">
    <div class="flex items-center justify-between gap-3 mb-2">
      <h2 class="text-xl font-semibold tracking-tight text-base-content">{{ t('ui.storage.CreateVolumeWizard.createVolume') }}</h2>
      <span class="text-xs text-base-content/70">{{ t('uip.storage.CreateVolumeWizard.stepOf', { p0: step + 1, p1: STEPS.length, p2: STEPS[step] }) }}</span>
    </div>
    <Progress class="h-0.5 rounded-full bg-base-200 mb-5" :model-value="((step + 1) / STEPS.length) * 100" indicator-class="rounded-full bg-primary transition-[width]" />

    <!-- Narrow: the volume so far as one line -->
    <p class="@3xl/content:hidden mb-4 text-xs text-base-content/70">
      <span class="font-bold tabular-nums text-sm text-base-content">{{ fmtBytes(usable) }}</span> {{ t('uip.storage.CreateVolumeWizard.usable', { p0: LEVEL_TEXT[s.level].title }) }}<template v-if="chosen.length"> · {{ chosen.map(d => d.name).join(', ') }}</template> ·
      <span>{{ s.mountpoint }}</span>
    </p>

    <p v-if="notice" role="status" class="mb-4 status-text text-warning"><span class="status-tag">[WARN]</span> {{ notice }}</p>
    <div class="grid @3xl/content:grid-cols-[1fr_15rem] gap-6">
      <section class="min-w-0">
        <!-- 1. Disks -->
        <template v-if="step === 0">
          <h3 class="text-sm font-semibold text-base-content mb-3">{{ t('ui.storage.CreateVolumeWizard.whichDisks') }}</h3>
          <p v-if="!freeDisks.length" class="text-sm text-base-content/70">{{ t('ui.storage.CreateVolumeWizard.noFreeDiskConnectA') }}</p>
          <ul v-else class="space-y-1.5">
            <li v-for="d in freeDisks" :key="d.name">
              <label class="flex items-center gap-3 rounded-lg border px-3 py-2.5 cursor-pointer transition-colors"
                :class="s.disks.has(d.name) ? 'border-base-content' : 'border-base-300 hover:border-base-300'">
                <Checkbox :model-value="s.disks.has(d.name)" @update:model-value="toggleDisk(d.name)" />
                <span class="font-mono text-sm text-base-content w-20 shrink-0">/dev/{{ d.name }}</span>
                <span class="flex-1 min-w-0 text-xs text-base-content/80 truncate">
                  {{ d.model || t('texts.unknownModel') }}<span v-if="d.serial"> · {{ d.serial }}</span><span v-if="diskLabel(d)"> · {{ diskLabel(d) }}</span>
                </span>
                <span class="tabular-nums text-xs text-base-content/80 shrink-0">{{ fmtBytes(d.size) }}</span>
              </label>
            </li>
          </ul>
          <p class="mt-3 text-xs text-warning">{{ t('ui.storage.CreateVolumeWizard.everythingOnTheChosenDisks') }}</p>
        </template>

        <!-- 2. Redundancy -->
        <template v-else-if="step === 1">
          <h3 class="text-sm font-semibold text-base-content mb-3 flex items-center gap-1.5">{{ t('ui.storage.CreateVolumeWizard.howShouldTheDataSurvive') }}<TermHelp term="raidLevel" /></h3>
          <RadioGroup v-model="s.level" class="gap-1.5" @update:model-value="levelPicked = true">
            <label v-for="l in levels" :key="l" class="flex items-start gap-3 rounded-lg border px-3 py-2.5 cursor-pointer transition-colors"
              :class="s.level === l ? 'border-base-content' : 'border-base-300 hover:border-base-300'">
              <RadioGroupItem :value="l" class="mt-0.5" />
              <span>
                <span class="block text-sm font-medium" :class="l === 'none' ? 'text-error' : 'text-base-content'">{{ LEVEL_TEXT[l].title }}</span>
                <span class="block text-xs text-base-content/70">{{ LEVEL_TEXT[l].text }} {{ levelLine(l) }}</span>
              </span>
            </label>
          </RadioGroup>
          <p v-if="levelsHint(chosen.length)" class="mt-3 text-xs text-base-content/70">{{ levelsHint(chosen.length) }}</p>
        </template>

        <!-- 3. Layout -->
        <template v-else-if="step === 2">
          <h3 class="text-sm font-semibold text-base-content mb-1">{{ t('ui.storage.CreateVolumeWizard.layout') }}</h3>
          <p class="text-xs text-base-content/70 mb-3">{{ t('ui.storage.CreateVolumeWizard.theVolumeIsALogical') }}</p>
          <div class="grid grid-cols-2 gap-3 max-w-md">
            <label class="text-xs text-base-content/70">{{ t('ui.storage.CreateVolumeWizard.volumeGroup') }}
              <Input v-model.trim="s.vg" class="mt-1 font-mono" maxlength="31" />
            </label>
            <label class="text-xs text-base-content/70">{{ t('ui.storage.CreateVolumeWizard.logicalVolume') }}
              <Input v-model.trim="s.lv" class="mt-1 font-mono" maxlength="31" />
            </label>
          </div>
          <p v-if="lvmVGs.some(v => v.name === s.vg)" class="mt-2 status-text text-error"><span class="status-tag">[ERR]</span> {{ t('uip.storage.CreateVolumeWizard.aVolumeGroupNamedAlready', { p0: s.vg }) }}</p>
          <Button variant="link" class="h-auto p-0 mt-4 text-base-content/70 hover:text-base-content" :aria-expanded="s.advanced" @click="s.advanced = !s.advanced">
            {{ s.advanced ? t('texts.hideAdvanced') : t('texts.advanced') }}
          </Button>
          <div v-if="s.advanced" class="mt-2 block max-w-xs text-xs text-base-content/70">
            <span id="lv-percent-label">{{ t('uip.storage.CreateVolumeWizard.useOfTheVolumeGroup', { p0: s.lvPercent }) }}</span>
            <Slider
              class="mt-2"
              :model-value="[s.lvPercent]"
              :min="10" :max="100" :step="5"
              aria-labelledby="lv-percent-label"
              @update:model-value="v => { if (v?.[0] != null) s.lvPercent = v[0] }"
            />
            <span class="block mt-2">{{ t('ui.storage.CreateVolumeWizard.theRestStaysFreeIn') }}</span>
          </div>
        </template>

        <!-- 4. Filesystem -->
        <template v-else-if="step === 3">
          <h3 class="text-sm font-semibold text-base-content mb-1">{{ t('ui.storage.CreateVolumeWizard.filesystem') }}</h3>
          <p class="text-xs text-base-content/70 mb-3">{{ t('ui.storage.CreateVolumeWizard.ext4TheStandardLinuxFilesystem') }}</p>
          <label class="block max-w-xs text-xs text-base-content/70">{{ t('ui.storage.CreateVolumeWizard.label') }}
            <Input v-model.trim="s.label" class="mt-1 font-mono" maxlength="16" />
          </label>
          <div class="mt-4 max-w-md space-y-3 rounded-field border border-base-300 p-3">
            <label class="flex items-center gap-2 text-sm font-medium">
              <input v-model="s.encrypt" type="checkbox" class="checkbox checkbox-sm">
              {{ t('storage.luks.encrypt') }}
            </label>
            <template v-if="s.encrypt">
              <p class="text-xs text-base-content/70">{{ t('storage.luks.encryptHint') }}</p>
              <label class="block text-xs text-base-content/70">{{ t('storage.crypt.passphrase') }}
                <Input v-model="s.passphrase" type="password" autocomplete="new-password" maxlength="512" class="mt-1" />
              </label>
              <label class="block text-xs text-base-content/70">{{ t('storage.crypt.confirm') }}
                <Input v-model="s.confirm" type="password" autocomplete="new-password" maxlength="512" class="mt-1" :aria-invalid="!!s.confirm && s.confirm !== s.passphrase" />
                <span v-if="s.passphrase && s.passphrase.length < 8" class="mt-1 block text-error">{{ t('storage.crypt.tooShort') }}</span>
                <span v-else-if="s.confirm && s.confirm !== s.passphrase" class="mt-1 block text-error">{{ t('storage.crypt.mismatch') }}</span>
              </label>
              <label class="flex items-start gap-2 text-sm">
                <input v-model="s.keepKey" type="checkbox" class="checkbox checkbox-sm mt-0.5">
                <span>{{ t('storage.crypt.keep') }}<span class="mt-0.5 block text-xs text-base-content/70">{{ t('storage.crypt.keepHint') }}</span></span>
              </label>
              <p class="text-xs text-warning">{{ t('storage.crypt.lost') }}</p>
            </template>
          </div>
        </template>

        <!-- 5. Mount -->
        <template v-else-if="step === 4">
          <h3 class="text-sm font-semibold text-base-content mb-1">{{ t('ui.storage.CreateVolumeWizard.whereShouldItAppear') }}</h3>
          <p class="text-xs text-base-content/70 mb-3">{{ t('ui.storage.CreateVolumeWizard.theFolderTheVolumeIs') }}</p>
          <label class="block max-w-md text-xs text-base-content/70">{{ t('ui.storage.CreateVolumeWizard.folder') }}
            <Input v-model.trim="s.mountpoint" class="mt-1 font-mono" @input="s.mountEdited = true" />
          </label>
          <p v-if="mountError" class="mt-2 status-text text-error"><span class="status-tag">[ERR]</span> {{ mountError }}</p>
        </template>

        <!-- 6. Access -->
        <template v-else-if="step === 5">
          <h3 class="text-sm font-semibold text-base-content mb-3">{{ t('ui.storage.CreateVolumeWizard.whoCanUseIt') }}</h3>
          <RadioGroup v-model="s.access" class="gap-1.5 max-w-lg">
            <label class="flex items-start gap-3 cursor-pointer"><RadioGroupItem value="shared" class="mt-0.5" />
              <span class="text-sm text-base-content">{{ t('ui.storage.CreateVolumeWizard.youAndTheSharedGroup') }}<span class="block text-xs text-base-content/70">{{ t('ui.storage.CreateVolumeWizard.writableByYouAndBy') }}</span></span></label>
            <label v-if="isAdmin" class="flex items-start gap-3 cursor-pointer"><RadioGroupItem value="user" class="mt-0.5" />
              <span class="text-sm text-base-content">{{ t('ui.storage.CreateVolumeWizard.anotherUser') }}<span class="block text-xs text-base-content/70">{{ t('ui.storage.CreateVolumeWizard.ownedByTheUserYou') }}</span></span></label>
            <label class="flex items-start gap-3 cursor-pointer"><RadioGroupItem value="keep" class="mt-0.5" />
              <span class="text-sm text-base-content">{{ t('ui.storage.CreateVolumeWizard.onlyRoot') }}<span class="block text-xs text-base-content/70">{{ t('ui.storage.CreateVolumeWizard.leftAsRootRootFor') }}</span></span></label>
          </RadioGroup>
          <NativeSelect wrapper-class="mt-3 max-w-xs" v-if="s.access === 'user'" v-model="s.ownerUserId" :aria-label="t('ui.storage.CreateVolumeWizard.owner')">
            <NativeSelectOption value="" disabled>{{ t('ui.storage.CreateVolumeWizard.chooseAUser') }}</NativeSelectOption>
            <NativeSelectOption v-for="u in users" :key="u.id" :value="u.id">{{ u.displayName || u.username }} ({{ u.username }})</NativeSelectOption>
          </NativeSelect>

          <div v-if="isAdmin" class="mt-5 space-y-3 max-w-lg">
            <label class="flex items-start gap-3 cursor-pointer"><Checkbox class="mt-1" v-model="s.createPlace" />
              <span class="text-sm text-base-content">{{ t('ui.storage.CreateVolumeWizard.createAPlace') }}<span class="block text-xs text-base-content/70">{{ t('ui.storage.CreateVolumeWizard.soUsersSeeItIn') }}</span></span></label>
            <Input v-if="s.createPlace" v-model="s.placeName" class="max-w-xs" :aria-label="t('ui.storage.CreateVolumeWizard.placeName')" maxlength="64" />
            <label v-if="s.createPlace" class="flex items-start gap-3 cursor-pointer"><Checkbox class="mt-1" v-model="s.share" />
              <span class="text-sm text-base-content">{{ t('ui.storage.CreateVolumeWizard.shareItOverSmb') }}<span class="block text-xs text-base-content/70">{{ t('ui.storage.CreateVolumeWizard.reachableFromOtherComputersOn') }}</span></span></label>
            <Input v-if="s.createPlace && s.share" v-model.trim="s.smbName" class="max-w-xs font-mono" :aria-label="t('ui.storage.CreateVolumeWizard.shareName')" maxlength="32" />
          </div>
        </template>

        <!-- 7. Review -->
        <template v-else>
          <h3 class="text-sm font-semibold text-base-content mb-3">{{ t('ui.storage.CreateVolumeWizard.review') }}</h3>
          <dl class="rounded-xl border border-base-300 bg-base-100 divide-y divide-base-300 text-sm max-w-lg">
            <div class="flex gap-4 px-4 py-2"><dt class="w-28 shrink-0 text-base-content/70">{{ t('ui.storage.CreateVolumeWizard.disks') }}</dt><dd class="font-mono text-xs self-center">{{ chosen.map(d => `/dev/${d.name}`).join(', ') }}</dd></div>
            <div class="flex gap-4 px-4 py-2"><dt class="w-28 shrink-0 text-base-content/70">{{ t('ui.storage.CreateVolumeWizard.redundancy') }}</dt><dd>{{ LEVEL_TEXT[s.level].title }}</dd></div>
            <div class="flex gap-4 px-4 py-2"><dt class="w-28 shrink-0 text-base-content/70">LVM</dt><dd class="text-xs self-center"><span class="font-mono">{{ s.vg }}/{{ s.lv }}</span> · <span class="tabular-nums">{{ s.lvPercent }}%</span></dd></div>
            <div class="flex gap-4 px-4 py-2"><dt class="w-28 shrink-0 text-base-content/70">{{ t('ui.storage.CreateVolumeWizard.filesystem') }}</dt><dd class="text-xs self-center">{{ t('uip.storage.CreateVolumeWizard.ext4', { p0: s.label }) }}</dd></div>
            <div class="flex gap-4 px-4 py-2"><dt class="w-28 shrink-0 text-base-content/70">{{ t('ui.storage.CreateVolumeWizard.folder') }}</dt><dd class="font-mono text-xs self-center">{{ s.mountpoint }}</dd></div>
            <div v-if="isAdmin && s.createPlace" class="flex gap-4 px-4 py-2"><dt class="w-28 shrink-0 text-base-content/70">{{ t('ui.storage.CreateVolumeWizard.place') }}</dt><dd>{{ s.placeName }}<template v-if="s.share"> {{ t('ui.storage.CreateVolumeWizard.sharedAs') }} <span class="font-mono text-xs">{{ s.smbName }}</span></template></dd></div>
          </dl>
          <p class="mt-3 text-xs text-base-content/70">{{ t('ui.storage.CreateVolumeWizard.nextHsiShowsEveryCommand') }}</p>
          <p v-if="error" role="alert" class="mt-3 status-text text-error"><span class="status-tag">[ERR]</span> {{ error }}</p>
        </template>
      </section>

      <!-- The volume as it will be -->
      <aside class="hidden @3xl/content:block self-start rounded-xl border border-base-300 bg-base-100 p-4 space-y-2">
        <p class="eyebrow">{{ t('ui.storage.CreateVolumeWizard.yourVolume') }}</p>
        <p><span class="font-figure font-bold text-2xl tabular-nums text-base-content">{{ fmtBytes(usable) }}</span> <span class="text-xs text-base-content/70">{{ t('texts.usable2') }}</span></p>
        <p class="text-xs" :class="s.level === 'none' ? 'text-error' : 'text-base-content/80'">
          {{ LEVEL_TEXT[s.level].title }}<template v-if="tolerates"> {{ t('uip.storage.CreateVolumeWizard.survivesFailed', { p0: tolerates, p1: tolerates === 1 ? t('texts.disk') : t('texts.disks2') }) }}</template>
        </p>
        <p class="text-xs text-base-content/70">{{ chosen.length ? chosen.map(d => d.name).join(', ') : t('texts.noDiskChosen') }}</p>
        <p class="font-mono text-xs text-base-content/80">{{ s.mountpoint }}</p>
        <p v-if="isAdmin && s.createPlace" class="text-xs text-base-content/70">{{ t('uip.storage.CreateVolumeWizard.place', { p0: s.placeName }) }}<template v-if="s.share"> {{ t('ui.storage.CreateVolumeWizard.smbShare') }}</template></p>
      </aside>
    </div>

    <div class="mt-6 flex items-center justify-between gap-3 border-t border-base-300 pt-4">
      <Button variant="ghost" size="sm" v-if="step > 0" @click="step--">{{ t('ui.storage.CreateVolumeWizard.back') }}</Button>
      <Button variant="ghost" size="sm" v-else @click="emit('navigate', 'volumes')">{{ t('ui.storage.CreateVolumeWizard.cancel') }}</Button>
      <Button size="sm" v-if="step < STEPS.length - 1" :disabled="!canNext" @click="step++">{{ t('uip.storage.CreateVolumeWizard.next', { p0: STEPS[step + 1] }) }}</Button>
      <Button size="sm" v-else-if="done" @click="emit('navigate', 'volumes')">{{ t('ui.storage.CreateVolumeWizard.goToVolumes') }}</Button>
      <Button variant="destructive" size="sm" v-else :disabled="!chosen.length" @click="create">{{ t('ui.storage.CreateVolumeWizard.createVolume') }}</Button>
    </div>
  </div>
</template>
