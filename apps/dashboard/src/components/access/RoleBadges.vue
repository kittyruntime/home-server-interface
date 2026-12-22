<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { Badge } from '@/components/ui/badge'
import { useAuth } from '../../lib/auth'

defineProps<{ user: { id: string; isAdmin: boolean; isUserManager: boolean; capabilities: { capability: string }[] } }>()
const { t } = useI18n()
const { currentUserId } = useAuth()
</script>

<template>
  <Badge v-if="user.id === currentUserId" variant="outline">{{ t('access.role.you') }}</Badge>
  <Badge v-if="user.isAdmin">{{ t('access.role.admin') }}</Badge>
  <template v-else>
    <Badge v-if="user.isUserManager" variant="secondary">{{ t('access.role.manager') }}</Badge>
    <Badge v-if="user.capabilities.some(c => c.capability === 'storage')" variant="secondary">{{ t('access.role.storage') }}</Badge>
  </template>
</template>
