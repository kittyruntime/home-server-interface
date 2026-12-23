<script setup lang="ts">
import PageHeader from './ui/PageHeader.vue'
import { useI18n } from 'vue-i18n'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Card } from '@/components/ui/card'
import { CheckIcon, ChevronDownIcon, CircleArrowUpIcon, ExternalLinkIcon, TriangleAlertIcon } from '@lucide/vue'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { formatDateTime, formatDay } from '../lib/format-date'
import { lastResultText, lastResultIsProblem, previousVersionText, rollbackCommand } from '../lib/update-result'
import LoadingState from './ui/LoadingState.vue'
import { computed, ref } from 'vue'
import { trpc } from '../lib/trpc'
import ReleaseNotes from './ReleaseNotes.vue'
import CommunityLinks from './CommunityLinks.vue'
import StarButton from './StarButton.vue'
import WhatsNewDialog from './WhatsNewDialog.vue'
import type { WhatsNew } from '../lib/whats-new'
import { useConfirm } from '../lib/confirm'
import { startMaintenance } from '../lib/maintenance'
import BusyLabel from './ui/BusyLabel.vue'
import { Button } from '@/components/ui/button'
import { usePoll } from '../lib/poll'

const { t } = useI18n()

type Status = Awaited<ReturnType<typeof trpc.update.status.query>>
type Preflight = Awaited<ReturnType<typeof trpc.update.preflight.query>>

const status   = ref<Status | null>(null)
const preflight = ref<Preflight | null>(null)
const preflightLoading = ref(false)
const loading  = ref(true)
const applying = ref(false)
const checking = ref(false)
const error    = ref<string | null>(null)
const restarting = ref(false)
const rebooting = ref(false)
const { confirm } = useConfirm()

async function fetchStatus() {
  try {
    status.value = await trpc.update.status.query()
    error.value = null
    if (status.value.hasUpdate) fetchPreflight()
  } catch (e: any) {
    error.value = e?.message ?? t('uis.settings.UpdateSection.failedToFetchUpdateStatus')
  } finally {
    loading.value = false
  }
}

async function fetchPreflight() {
  preflightLoading.value = true
  try {
    preflight.value = await trpc.update.preflight.query()
  } catch {
    preflight.value = null
  } finally {
    preflightLoading.value = false
  }
}

async function checkNow() {
  checking.value = true
  error.value = null
  try {
    await trpc.update.check.mutate()
    await fetchStatus()
  } catch (e: any) {
    error.value = e?.message ?? t('uis.settings.UpdateSection.failedToCheckForUpdates')
  } finally {
    checking.value = false
  }
}

async function applyUpdate() {
  if (!status.value?.latest) return
  applying.value = true
  error.value = null
  try {
    await trpc.update.execute.mutate({ version: status.value.latest })
    startMaintenance('update', status.value.latest)
  } catch (e: any) {
    error.value = e?.message ?? t('uis.settings.UpdateSection.failedToScheduleUpdate')
    applying.value = false
  }
}

async function restartSoftware() {
  const accepted = await confirm(
    t('uis.settings.UpdateSection.restartHsiNowTheInterface'),
    { title: t('uis.settings.UpdateSection.restartHsi'), confirmLabel: t('uis.settings.UpdateSection.restartNow'), danger: true },
  )
  if (!accepted) return
  restarting.value = true
  error.value = null
  try {
    await trpc.update.restart.mutate()
    startMaintenance('restart')
  } catch (e: any) {
    error.value = e?.message ?? t('uis.settings.UpdateSection.failedToRestartHsi')
    restarting.value = false
  }
}

async function rebootHost() {
  const accepted = await confirm(
    t('uis.settings.UpdateSection.rebootTheEntireServerHsi'),
    { title: t('uis.settings.UpdateSection.rebootServer'), confirmLabel: t('uis.settings.UpdateSection.continue'), danger: true },
  )
  if (!accepted) return
  const confirmed = await confirm(
    t('uis.settings.UpdateSection.finalConfirmationRebootThePhysical'),
    { title: t('uis.settings.UpdateSection.confirmServerReboot'), confirmLabel: t('uis.settings.UpdateSection.rebootServer'), danger: true },
  )
  if (!confirmed) return
  rebooting.value = true
  error.value = null
  try {
    await trpc.update.rebootHost.mutate()
    startMaintenance('reboot')
  } catch (e: any) {
    error.value = e?.message ?? t('uis.settings.UpdateSection.failedToRebootTheServer')
    rebooting.value = false
  }
}

const busy = computed(() => applying.value || restarting.value || rebooting.value || !!status.value?.pending)
// Only what stands in the way is worth a line: the rest is "ready".
const problems = computed(() => preflight.value?.checks.filter(c => c.status !== 'ok') ?? [])
const goBack = computed(() => status.value && previousVersionText(status.value.rollbackTarget, status.value.current, formatDay))

// The installed version's notes, on request.
const notes = ref<WhatsNew | null>(null)
async function showNotes() {
  try {
    notes.value = { current: status.value?.current ?? '', releases: await trpc.update.notes.query(), more: false }
  } catch (e: any) {
    error.value = e?.message ?? t('whatsNew.loadFailed')
  }
}

usePoll(fetchStatus, 60_000)
</script>

<template>
  <div>
    <PageHeader :title="t('ui.settings.UpdateSection.updates')" />

    <LoadingState v-if="loading" variant="compact" />
    <Alert v-if="error" variant="destructive" class="mb-4"><AlertDescription>{{ error }}</AlertDescription></Alert>

    <div v-if="status" class="space-y-4">
      <!-- The version: where it stands, and what to do about it. -->
      <Card class="block gap-0 divide-y divide-base-300 overflow-hidden py-0">
        <div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-5 py-4">
          <div class="min-w-0">
            <p class="font-figure text-xl text-base-content">{{ status.current }}</p>
            <p class="mt-1 flex flex-wrap items-center gap-x-1.5 text-sm">
              <span v-if="status.hasUpdate" class="inline-flex items-center gap-1.5 text-base-content">
                <CircleArrowUpIcon class="size-4 shrink-0" aria-hidden="true" />{{ t('ui.settings.UpdateSection.versionAvailable', { version: status.latest }) }}
              </span>
              <span v-else-if="status.checkedAt" class="inline-flex items-center gap-1.5 text-success">
                <CheckIcon class="size-4 shrink-0" aria-hidden="true" />{{ t('ui.settings.UpdateSection.upToDate') }}
              </span>
              <span v-if="!status.hasUpdate" class="text-xs text-base-content/70">
                {{ status.checkedAt ? t('uip.settings.UpdateSection.lastChecked', { p0: formatDateTime(status.checkedAt) }) : t('ui.settings.UpdateSection.neverChecked') }}
              </span>
            </p>
          </div>
          <div class="flex items-center gap-2">
            <Button :variant="status.hasUpdate ? 'ghost' : 'outline'" size="sm" :disabled="checking || busy" @click="checkNow">
              <BusyLabel :busy="checking" :busy-label="t('ui.settings.UpdateSection.checking')">{{ t('ui.settings.UpdateSection.checkNow') }}</BusyLabel>
            </Button>
            <Button v-if="status.hasUpdate" size="sm" :disabled="busy || (preflight ? !preflight.canApply : false)" @click="applyUpdate">
              <BusyLabel :busy="applying || status.pending" :busy-label="t('ui.settings.UpdateSection.scheduling')">{{ t('ui.settings.UpdateSection.install') }}</BusyLabel>
            </Button>
          </div>
        </div>

        <!-- An update that failed, or left settings behind, stays in sight. -->
        <div v-if="status.lastResult && (lastResultIsProblem(status.lastResult) || status.lastResult.status === 'partial')" class="space-y-2 px-5 py-4 text-sm">
          <p :class="status.lastResult.status === 'partial' ? 'text-warning' : 'text-error'">
            {{ lastResultText(status.lastResult) }}
            <span class="text-xs text-base-content/70">{{ formatDateTime(status.lastResult.at) }}</span>
          </p>
          <template v-if="status.lastResult.skippedSettings?.length">
            <p class="text-base-content/80">{{ t('ui.settings.UpdateSection.theUpdateIsCompleteThese') }}</p>
            <ul class="list-disc space-y-2 pl-5 text-base-content/80">
              <li v-for="(item, index) in status.lastResult.skippedSettings" :key="index">
                <strong>{{ item.application }} ({{ item.setting }})</strong>: {{ item.reason }}.
                {{ item.remediation }}
              </li>
            </ul>
          </template>
        </div>

        <!-- The update on offer: what stands in its way, then what it brings. -->
        <div v-if="status.hasUpdate" class="space-y-3 px-5 py-4">
          <ul v-if="problems.length" class="space-y-1.5">
            <li v-for="c in problems" :key="c.id" class="flex items-start gap-2 text-sm">
              <TriangleAlertIcon :class="['mt-0.5 size-4 shrink-0', c.status === 'fail' ? 'text-error' : 'text-warning']" aria-hidden="true" />
              <span class="min-w-0 text-base-content">{{ t(`ui.settings.UpdateSection.check.${c.id}${c.id === 'disk' && c.value ? 'Low' : ''}`, { value: c.value }) }}</span>
            </li>
          </ul>
          <p class="text-xs text-base-content/70">
            {{ preflight && !preflight.canApply ? t('ui.settings.UpdateSection.aPreFlightCheckIs') : t('ui.settings.UpdateSection.theServerWillRestartAfter') }}
          </p>
          <div v-if="status.releaseNotes" class="max-h-72 overflow-y-auto" tabindex="0" role="region" :aria-label="t('uip.settings.UpdateSection.whatSNewIn', { p0: status.latest })">
            <ReleaseNotes :source="status.releaseNotes" />
          </div>
        </div>

        <Collapsible>
          <div class="flex flex-wrap items-center gap-x-5 gap-y-1 px-5 py-3 text-xs">
            <button type="button" class="text-base-content/80 hover:text-base-content hover:underline" @click="showNotes">{{ t('whatsNew.again') }}</button>
            <a :href="`${status.repoUrl}/releases`" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 text-base-content/80 hover:text-base-content hover:underline">
              {{ t('ui.settings.UpdateSection.allVersions') }}<ExternalLinkIcon class="size-3" aria-hidden="true" />
            </a>
            <CollapsibleTrigger v-if="goBack" class="group inline-flex items-center gap-1 rounded-sm text-base-content/80 outline-none hover:text-base-content focus-visible:ring-3 focus-visible:ring-base-content/30 sm:ml-auto">
              {{ t('ui.settings.UpdateSection.goBack') }}
              <ChevronDownIcon class="size-3.5 transition-transform group-data-[state=open]:rotate-180" aria-hidden="true" />
            </CollapsibleTrigger>
          </div>
          <CollapsibleContent v-if="goBack" class="space-y-2 px-5 pb-4 text-sm text-base-content/80">
            <p v-if="status.lastResult && lastResultText(status.lastResult)">
              {{ lastResultText(status.lastResult) }}
              <span class="text-xs text-base-content/70">{{ formatDateTime(status.lastResult.at) }}</span>
            </p>
            <p>{{ goBack }}</p>
            <code class="block overflow-x-auto rounded-field bg-base-200 px-3 py-2 font-mono text-xs text-base-content">{{ rollbackCommand(status.rollbackCommand) }}</code>
          </CollapsibleContent>
        </Collapsible>
      </Card>

      <!-- Both ask for confirmation before anything stops. -->
      <Card class="block gap-0 divide-y divide-base-300 overflow-hidden py-0">
        <div class="flex items-center justify-between gap-4 px-5 py-3.5">
          <div class="min-w-0">
            <p class="text-sm font-medium text-base-content">{{ t('ui.settings.UpdateSection.restartHsi') }}</p>
            <p class="mt-0.5 text-xs text-base-content/70">{{ t('ui.settings.UpdateSection.restartHint') }}</p>
          </div>
          <Button variant="outline" size="sm" class="shrink-0" :aria-label="t('ui.settings.UpdateSection.restartHsi')" :disabled="busy" @click="restartSoftware">
            <BusyLabel :busy="restarting" :busy-label="t('ui.settings.UpdateSection.restarting')">{{ t('ui.settings.UpdateSection.restart') }}</BusyLabel>
          </Button>
        </div>
        <div class="flex items-center justify-between gap-4 px-5 py-3.5">
          <div class="min-w-0">
            <p class="text-sm font-medium text-base-content">{{ t('ui.settings.UpdateSection.rebootServer') }}</p>
            <p class="mt-0.5 text-xs text-base-content/70">{{ t('ui.settings.UpdateSection.rebootHint') }}</p>
          </div>
          <Button variant="outline" size="sm" class="shrink-0 text-error" :aria-label="t('ui.settings.UpdateSection.rebootServer')" :disabled="busy" @click="rebootHost">
            <BusyLabel :busy="rebooting" :busy-label="t('ui.settings.UpdateSection.restarting')">{{ t('ui.settings.UpdateSection.reboot') }}</BusyLabel>
          </Button>
        </div>
      </Card>

      <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5">
        <CommunityLinks />
        <StarButton />
      </div>
    </div>
    <WhatsNewDialog v-if="notes" :news="notes" @close="notes = null" />
  </div>
</template>
