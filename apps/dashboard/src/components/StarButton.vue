<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { StarIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { REPO_URL } from '../lib/project'

const { t } = useI18n()
</script>

<template>
  <Button as="a" :href="REPO_URL" target="_blank" rel="noopener noreferrer" variant="secondary" size="sm" class="group">
    <StarIcon class="text-warning group-hover:fill-current" aria-hidden="true" />{{ t('whatsNew.links.star') }}
  </Button>
</template>
