<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { trpc } from '../../../lib/trpc'
import { formatBytes, formatDuration } from '../../../lib/file-details'
import { formatDateTime } from '../../../lib/format-date'

const props = defineProps<{ file: { path: string; name: string; size: number | null; mtime?: string } }>()
const { t } = useI18n()

type Media = { width?: number; height?: number; duration?: number; format?: string; video?: string; audio?: string }
const media = ref<Media | null>(null)
let seq = 0
watch(() => props.file.path, async path => {
  const mine = ++seq
  media.value = null
  const r = await trpc.fs.details.query({ path, kind: 'media' }).catch(() => null)
  if (mine === seq && r && 'probed' in r) media.value = r
}, { immediate: true })

const lines = computed(() => {
  const m = media.value
  return [
    [t('media.info.date'), props.file.mtime ? formatDateTime(props.file.mtime) : ''],
    [t('media.info.size'), props.file.size === null ? '' : formatBytes(props.file.size)],
    [t('files.details.dimensions'), m?.width && m.height ? `${m.width} × ${m.height}` : ''],
    [t('files.details.duration'), m?.duration ? formatDuration(m.duration) : ''],
    [t('files.details.codecs'), [m?.video, m?.audio].filter(Boolean).join(', ')],
    [t('files.details.container'), m?.format ?? ''],
    [t('media.info.folder'), props.file.path.slice(0, props.file.path.lastIndexOf('/')) || '/'],
  ].filter(l => l[1])
})
</script>

<template>
  <div class="space-y-4 text-sm">
    <p class="font-medium break-words text-white">{{ file.name }}</p>
    <dl class="space-y-3">
      <div v-for="[label, value] in lines" :key="label">
        <dt class="text-xs text-white/60">{{ label }}</dt>
        <dd class="break-words text-white/90 tabular-nums">{{ value }}</dd>
      </div>
    </dl>
  </div>
</template>
