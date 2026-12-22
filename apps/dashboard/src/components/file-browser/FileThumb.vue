<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { PlayIcon } from '@lucide/vue'
import FileTypeIcon from './FileTypeIcon.vue'
import { categoryOf } from '../../lib/file-category'
import { formatDuration } from '../../lib/file-details'
import { useThumb, type ThumbSize } from '../../lib/thumbs'

// A file's picture, filling its frame, or its icon when it has none.
const props = withDefaults(defineProps<{
  file: { path: string; name: string; type?: 'dir' | 'file'; mtime?: string; size?: number | null }
  size?: ThumbSize
  fit?: 'cover' | 'contain'
  /** Classes of the icon shown instead. */
  icon?: string
  /** How long a film or a song lasts, in a corner. */
  badge?: boolean
}>(), { size: 256, fit: 'cover', icon: 'size-10', badge: false })

const { thumb, loading } = useThumb(() => props.file.type === 'dir' ? null : props.file, () => props.size)
const shown = ref(false)
const broken = ref(false)
watch(() => thumb.value?.url, () => { shown.value = false; broken.value = false })
const video = computed(() => categoryOf(props.file.name) === 'video')
</script>

<template>
  <span class="relative flex items-center justify-center overflow-hidden">
    <img
      v-if="thumb?.url && !broken" :src="thumb.url" alt="" draggable="false" decoding="async"
      :class="['transition-opacity duration-200', fit === 'cover' ? 'size-full object-cover' : 'max-h-full max-w-full rounded-[inherit] object-contain', shown ? 'opacity-100' : 'opacity-0']"
      @load="shown = true" @error="broken = true"
    >
    <FileTypeIcon v-else :name="file.name" :dir="file.type === 'dir'" :class="[icon, loading && 'opacity-40']" aria-hidden="true" />
    <span v-if="badge && thumb?.duration" class="absolute right-1.5 bottom-1.5 inline-flex items-center gap-1 rounded bg-black/70 px-1.5 py-0.5 text-2xs font-medium tabular-nums text-white">
      <PlayIcon v-if="video" class="size-2.5 fill-current" aria-hidden="true" />{{ formatDuration(thumb.duration) }}
    </span>
  </span>
</template>
