<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, onMounted, ref } from 'vue'
import { Card } from '@/components/ui/card'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { trpc } from '../../lib/trpc'
import { applyPlanned } from '../../lib/plan'

// A hard disk's standby delay (hdparm -S, kept in a udev rule) and whether it
// spins now. Reading the state never wakes the disk.
const props = defineProps<{ name: string }>()
const { t } = useI18n()

type Power = Awaited<ReturnType<typeof trpc.storage.diskPower.query>>
const power = ref<Power | null>(null)
const error = ref('')
const busy = ref(false)

async function load() {
  try { power.value = await trpc.storage.diskPower.query() } catch (e) { error.value = e instanceof Error ? e.message : String(e) }
}
onMounted(load)

const disk = computed(() => power.value?.disks.find(d => d.name === props.name) ?? null)

function delayLabel(m: number): string {
  if (m === 0) return t('storage.standby.never')
  return m < 60 ? t('storage.standby.minutes', { n: m }) : t('storage.standby.hours', { n: m / 60 })
}

async function choose(minutes: number) {
  const d = disk.value
  if (!d || minutes === d.minutes) return
  error.value = ''
  busy.value = true
  try {
    await applyPlanned('disk.spindown', { serial: d.serial, minutes }, {
      title: t('storage.standby.planTitle', { disk: `/dev/${d.name}` }), actionLabel: t('storage.standby.apply'),
    })
    await load()
  } catch (e) {
    if (e instanceof Error && e.message) error.value = e.message
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div v-if="disk && disk.rotational && !disk.system">
    <h3 class="eyebrow mb-2">{{ t('storage.standby.title') }}</h3>
    <Card class="block gap-0 py-0 px-4 py-3 text-sm space-y-2">
      <div class="flex flex-wrap items-center gap-3">
        <span class="inline-flex items-center gap-1.5">
          <span :class="['size-2 rounded-full', disk.state === 'standby' ? 'bg-info' : disk.state === 'active' ? 'bg-success' : 'bg-base-content/30']" aria-hidden="true" />
          {{ t(`storage.standby.state.${disk.state}`) }}
        </span>
        <label class="ml-auto flex items-center gap-2 text-xs text-base-content/70">
          {{ t('storage.standby.after') }}
          <NativeSelect :model-value="String(disk.minutes)" :disabled="busy || !power?.hdparm || !disk.serial" class="w-36" @update:model-value="v => choose(Number(v))">
            <NativeSelectOption v-for="m in power?.choices ?? []" :key="m" :value="String(m)">{{ delayLabel(m) }}</NativeSelectOption>
          </NativeSelect>
        </label>
      </div>
      <p class="text-xs text-base-content/70">{{ t('storage.standby.hint') }}</p>
      <p v-if="!power?.hdparm" class="status-text text-warning"><span class="status-tag">[WARN]</span> {{ t('storage.standby.noHdparm') }}</p>
      <p v-if="error" role="alert" class="status-text text-error"><span class="status-tag">[ERR]</span> {{ error }}</p>
    </Card>
  </div>
</template>
