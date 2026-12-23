<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { SIDE_BY_SIDE } from '../../lib/network-list'
import { networkLabel, type ServerAddress } from '../../lib/share-network'

// The server is on several networks: the one the computer to connect is on
// decides of the address. It starts on the viewer's own; with a single
// network there is nothing to choose, and nothing shows.
const props = defineProps<{ addresses: ServerAddress[] }>()
const model = defineModel<string | undefined>({ required: true })
const { t } = useI18n()

const KEY = 'share-network'
const current = computed(() => props.addresses.find(a => a.address === model.value) ?? props.addresses[0])
onMounted(() => {
  if (model.value) return
  let kept: string | null = null
  try { kept = localStorage.getItem(KEY) } catch { /* storage unavailable */ }
  model.value = props.addresses.find(a => a.address === kept)?.address
})
function pick(address: string) {
  model.value = address
  try { localStorage.setItem(KEY, address) } catch { /* for this visit only */ }
}
</script>

<template>
  <div v-if="addresses.length > 1" class="flex flex-wrap items-center gap-x-3 gap-y-2">
    <span id="share-network" class="text-sm text-base-content/80">{{ t('sharing.network.label') }}</span>
    <!-- Many networks (VLANs): a list, where typing the start of one finds it. -->
    <NativeSelect v-if="addresses.length > SIDE_BY_SIDE" :model-value="current?.address" wrapper-class="w-full @md:w-auto" class="font-mono text-xs" aria-labelledby="share-network"
      @update:model-value="v => pick(String(v))">
      <NativeSelectOption v-for="a in addresses" :key="a.address" :value="a.address">
        {{ networkLabel(a, addresses) }} · {{ a.device }}{{ a.viewer ? ` (${t('sharing.network.yours')})` : '' }}
      </NativeSelectOption>
    </NativeSelect>
    <ToggleGroup v-else type="single" variant="tabs" size="sm" aria-labelledby="share-network" class="max-w-full flex-wrap"
      :model-value="current?.address" @update:model-value="v => { if (typeof v === 'string' && v) pick(v) }">
      <ToggleGroupItem v-for="a in addresses" :key="a.address" :value="a.address" :title="`${a.address} · ${a.device}`" class="gap-1.5">
        <span class="font-mono text-xs">{{ networkLabel(a, addresses) }}</span>
        <span v-if="a.viewer" class="text-2xs opacity-70">{{ t('sharing.network.yours') }}</span>
      </ToggleGroupItem>
    </ToggleGroup>
  </div>
</template>
