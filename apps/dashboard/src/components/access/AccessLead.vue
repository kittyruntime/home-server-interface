<script setup lang="ts">
import { UsersIcon } from '@lucide/vue'
import UserAvatar from '../UserAvatar.vue'
import PlaceIcon from '../PlaceIcon.vue'

// The picture in front of a user, a group or a place, the same everywhere.
defineProps<{ kind: 'user' | 'group' | 'place'; name: string; icon?: string | null; small?: boolean }>()
</script>

<template>
  <UserAvatar v-if="kind === 'user'" :username="name" :class="small ? 'size-5 text-2xs' : 'size-8 text-2xs'" />
  <span v-else :class="['inline-flex shrink-0 items-center justify-center bg-base-content/8 text-base-content/80', small ? 'size-5 rounded' : 'size-8 rounded-field', kind === 'group' && 'rounded-full']" aria-hidden="true">
    <UsersIcon v-if="kind === 'group'" :class="small ? 'size-3' : 'size-4'" />
    <PlaceIcon v-else :icon="icon" :class="small ? 'size-3 text-xs' : 'size-4 text-base'" />
  </span>
</template>
