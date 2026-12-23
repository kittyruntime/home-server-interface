<script setup lang="ts">
import { usePageTitle } from '../lib/page-title'
import { useI18n } from 'vue-i18n'
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbSeparator } from '@/components/ui/breadcrumb'
import { Card } from '@/components/ui/card'
import { ref, computed, onMounted } from 'vue'
import { useRoute } from 'vue-router'
import { trpc } from '../lib/trpc'
import LoadingState from '../components/ui/LoadingState.vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

const { t } = useI18n()

const route = useRoute()
const token = route.params.token as string

type Info = Awaited<ReturnType<typeof trpc.shareLink.info.query>>
const info = ref<Info | null>(null)
const loading = ref(true)
const password = ref('')
const accessToken = ref<string | null>(null)
const unlockError = ref('')
const loadError = ref('')
const subPath = ref('')
const entries = ref<{ name: string; type: 'dir' | 'file'; size: number | null }[]>([])
usePageTitle(() => [info.value?.state === 'ok' && 'name' in info.value ? info.value.name : t('pageTitle.shared')])

function fmtBytes(n: number | null | undefined) {
  if (n == null) return ''
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; let v = n
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++ }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${u[i]}`
}

function downloadUrl(relPath: string, inline = false) {
  const p = new URLSearchParams()
  if (relPath) p.set('path', relPath)
  if (accessToken.value) p.set('access', accessToken.value)
  if (inline) p.set('inline', '1')
  return `/s/${token}/download?${p.toString()}`
}

// Downloads the whole shared folder as one archive (always the share root).
function zipUrl() {
  return `/s/${token}/zip${accessToken.value ? '?access=' + accessToken.value : ''}`
}

async function loadInfo() {
  loading.value = true
  loadError.value = ''
  try { info.value = await trpc.shareLink.info.query({ token, accessToken: accessToken.value ?? undefined }) } catch { loadError.value = t('uis.views.SharePublicView.somethingWentWrongPleaseTry') } finally { loading.value = false }
}

async function submitPassword() {
  unlockError.value = ''
  try {
    const r = await trpc.shareLink.unlock.mutate({ token, password: password.value })
    accessToken.value = r.accessToken
    await loadInfo()          // info now returns kind/name/size
    const i = info.value
    if (i && i.state === 'ok' && 'kind' in i && i.kind === 'dir') {
      await loadDir('')
    }
  } catch { unlockError.value = t('uis.views.SharePublicView.wrongPassword') }
}

async function loadDir(path: string) {
  subPath.value = path
  loadError.value = ''
  try {
    const r = await trpc.shareLink.browse.query({ token, subPath: path, accessToken: accessToken.value ?? undefined })
    entries.value = r.entries
  } catch { loadError.value = t('uis.views.SharePublicView.couldNotOpenThisFolder') }
}

const crumbs = computed(() => subPath.value ? subPath.value.split('/').filter(Boolean) : [])

onMounted(async () => {
  await loadInfo()
  const i = info.value
  if (i && i.state === 'ok' && 'kind' in i && i.kind === 'dir') await loadDir('')
})
</script>

<template>
  <div class="min-h-screen flex items-center justify-center bg-base-100 p-4">
    <Card class="block gap-0 py-0 overflow-hidden w-full max-w-lg p-6">
      <p v-if="loadError && !loading" class="text-sm text-primary mb-3">{{ loadError }}</p>

      <LoadingState v-if="loading" variant="compact" />

      <!-- Unavailable states -->
      <div v-else-if="info && info.state !== 'ok'" class="text-center py-8">
        <h2 class="text-base font-semibold text-base-content">{{ t('ui.views.SharePublicView.linkUnavailable') }}</h2>
        <p class="text-sm text-base-content/70 mt-1">
          {{ info.state === 'expired' ? t('texts.thisLinkHasExpired')
            : info.state === 'exhausted' ? t('texts.thisLinkHasReachedItsDownloadLimit')
              : info.state === 'disabled' ? t('texts.thisLinkHasBeenRevoked')
                : t('texts.thisLinkDoesNotExist') }}
        </p>
      </div>

      <!-- Password gate -->
      <form v-else-if="info?.needsPassword" @submit.prevent="submitPassword" class="space-y-3">
        <h2 class="text-base font-semibold text-base-content">{{ t('ui.views.SharePublicView.passwordRequired') }}</h2>
        <Input v-model="password" type="password" :placeholder="t('ui.views.SharePublicView.enterPassword')" autofocus />
        <p v-if="unlockError" class="text-primary text-xs">{{ unlockError }}</p>
        <Button size="sm" type="submit">{{ t('ui.views.SharePublicView.unlock') }}</Button>
      </form>

      <!-- File -->
      <div v-else-if="info && info.state === 'ok' && 'kind' in info && info.kind === 'file'" class="text-center space-y-4">
        <h2 class="text-base font-semibold text-base-content break-all">{{ info.name }}</h2>
        <p class="text-xs text-base-content/70">{{ fmtBytes(info.size) }}</p>
        <Button as="a" size="sm" :href="downloadUrl('')" class="mx-auto">{{ t('ui.views.SharePublicView.download') }}</Button>
      </div>

      <!-- Folder -->
      <div v-else-if="info && info.state === 'ok' && 'kind' in info && info.kind === 'dir'" class="space-y-3">
        <div class="flex items-center justify-between gap-3">
          <Breadcrumb class="min-w-0">
            <BreadcrumbList class="text-xs sm:gap-1.5">
              <BreadcrumbItem>
                <BreadcrumbLink as="button" type="button" @click="loadDir('')">{{ info.name }}</BreadcrumbLink>
              </BreadcrumbItem>
              <template v-for="(c, i) in crumbs" :key="i">
                <BreadcrumbSeparator />
                <BreadcrumbItem>
                  <BreadcrumbLink as="button" type="button" @click="loadDir(crumbs.slice(0, i + 1).join('/'))">{{ c }}</BreadcrumbLink>
                </BreadcrumbItem>
              </template>
            </BreadcrumbList>
          </Breadcrumb>
          <Button as="a" variant="outline" size="xs" :href="zipUrl()" class="shrink-0">{{ t('ui.views.SharePublicView.downloadAllAsZip') }}</Button>
        </div>
        <ul class="divide-y divide-base-300">
          <li v-for="e in entries" :key="e.name" class="flex items-center justify-between py-2 text-sm">
            <Button variant="link" v-if="e.type === 'dir'" class="h-auto p-0 text-left text-base-content hover:text-primary"
              @click="loadDir((subPath ? subPath + '/' : '') + e.name)">📁 {{ e.name }}</Button>
            <span v-else class="text-base-content/80 truncate">{{ e.name }}</span>
            <Button as="a" variant="outline" size="xs" v-if="e.type === 'file'" :href="downloadUrl((subPath ? subPath + '/' : '') + e.name)"
              class="shrink-0">{{ t('ui.views.SharePublicView.download') }}</Button>
          </li>
        </ul>
      </div>
    </Card>
  </div>
</template>
