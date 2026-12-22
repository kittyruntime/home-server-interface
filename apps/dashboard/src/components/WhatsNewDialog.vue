<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import Modal from './ui/Modal.vue'
import ReleaseNotes from './ReleaseNotes.vue'
import CommunityLinks from './CommunityLinks.vue'
import StarButton from './StarButton.vue'
import { formatDay } from '../lib/format-date'
import type { WhatsNew } from '../lib/whats-new'

const props = defineProps<{ news: WhatsNew }>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
// A single version is named in the header; several each get a title.
const only = computed(() => props.news.releases.length === 1 ? props.news.releases[0] : null)
const modal = ref<InstanceType<typeof Modal> | null>(null)
</script>

<template>
  <Modal ref="modal" panel-class="w-full max-w-xl" initial-focus="[data-close]" @close="emit('close')">
    <template #header>
      <div class="min-w-0">
        <h2 class="text-base font-semibold text-base-content">{{ t('whatsNew.title') }}</h2>
        <p class="mt-0.5 text-xs text-base-content/70">
          <template v-if="only">{{ only.version }}<template v-if="only.date"> · {{ formatDay(only.date) }}</template></template>
          <template v-else>{{ t('whatsNew.updated', { version: news.current }) }}</template>
        </p>
      </div>
    </template>
    <div class="space-y-6 px-6 py-5">
      <p v-if="!news.releases.length" class="text-sm text-base-content/70">{{ t('whatsNew.none') }}</p>
      <section v-for="r in news.releases" :key="r.version">
        <h3 v-if="!only" class="mb-3 flex items-baseline gap-2">
          <span class="font-figure text-lg text-base-content">{{ r.version }}</span>
          <span v-if="r.date" class="text-xs text-base-content/70">{{ formatDay(r.date) }}</span>
        </h3>
        <ReleaseNotes :source="r.notes" comfortable />
      </section>
      <p v-if="news.more" class="text-xs text-base-content/70">{{ t('whatsNew.more') }}</p>
    </div>
    <template #footer>
      <div class="mb-1 flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-base-300 pb-3">
        <p class="min-w-0 flex-1 basis-48 text-xs text-base-content/70">{{ t('whatsNew.links.pitch') }}</p>
        <StarButton />
      </div>
      <CommunityLinks class="min-w-0 flex-1" />
      <Button data-close size="sm" @click="modal?.requestClose()">{{ t('whatsNew.close') }}</Button>
    </template>
  </Modal>
</template>
