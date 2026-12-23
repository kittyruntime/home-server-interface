<script setup lang="ts" generic="T extends string">
import AppPage from './AppPage.vue'
import SectionNav from './SectionNav.vue'
import type { SectionNavItem } from './section-nav'

// An app made of sections (Storage, Monitor, Sharing): their menu, and the
// page of the one that is open. It follows the width of the app (a desktop
// window or the classic view), not the screen's.
defineProps<{ items: SectionNavItem<T>[]; fill?: boolean }>()
const active = defineModel<T>({ required: true })
</script>

<template>
  <div class="@container h-full">
    <div class="flex h-full flex-col @2xl:flex-row">
      <SectionNav v-if="items.length > 1" v-model="active" :items="items" container />
      <AppPage :fill="fill"><slot /></AppPage>
    </div>
  </div>
</template>
