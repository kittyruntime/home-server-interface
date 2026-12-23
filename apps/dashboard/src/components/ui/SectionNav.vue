<script setup lang="ts" generic="T extends string">
import { groupSections, type SectionNavItem } from './section-nav'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from '@/components/ui/sidebar'

const { t } = useI18n()

// Section navigation of a panel (Settings, Storage, Monitor, Sharing): the
// daisyUI menu on wide layouts, a strip of tabs on narrow ones. `container`
// switches on the panel's width (a desktop window) instead of the screen's.
const props = defineProps<{
  items: SectionNavItem<T>[]
  container?: boolean
  /** The narrow layout lists the sections on a page of its own. */
  listed?: boolean
}>()
const active = defineModel<T>({ required: true })

const groups = computed(() => groupSections(props.items))

// The tab that is open stays in view, however it was opened.
const strip = ref<HTMLElement | null>(null)
function reveal(smooth: boolean) {
  const el = strip.value, tab = el?.querySelector<HTMLElement>('[aria-selected="true"]')
  if (!el || !tab) return
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  el.scrollTo({ left: tab.offsetLeft - (el.clientWidth - tab.offsetWidth) / 2, behavior: smooth && !calm ? 'smooth' : 'auto' })
}
onMounted(() => reveal(false))
watch(active, () => nextTick(() => reveal(true)))

function onKeydown(e: KeyboardEvent) {
  const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
  if (!step) return
  e.preventDefault()
  const next = props.items[(props.items.findIndex(i => i.id === active.value) + step + props.items.length) % props.items.length]
  if (!next) return
  active.value = next.id
  void nextTick(() => strip.value?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus({ preventScroll: true }))
}
</script>

<template>
  <!-- Narrow: the sections side by side, under a finger. A long list (Settings)
       is a page of its own instead (SectionList.vue), and has no strip. -->
  <div v-if="!listed" ref="strip" role="tablist" :aria-label="t('common.sections')"
    :class="['scroll-fade-x flex shrink-0 gap-1 border-b border-base-300 px-2 py-1.5', container ? '@2xl:hidden' : 'sm:hidden']" @keydown="onKeydown">
    <button v-for="item in items" :key="item.id" type="button" role="tab" :aria-selected="active === item.id" :tabindex="active === item.id ? 0 : -1"
      :class="['flex h-10 shrink-0 items-center gap-2 rounded-field px-3 text-sm font-medium whitespace-nowrap outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary',
               active === item.id ? 'bg-base-content/10 text-base-content' : 'text-base-content/70']"
      @click="active = item.id">
      <component :is="item.icon" class="size-4 shrink-0" aria-hidden="true" />{{ item.label }}
    </button>
  </div>

  <SidebarProvider
    :class="['min-h-0 w-auto shrink-0', container ? 'hidden @2xl:flex' : 'hidden sm:flex']"
    :style="{ '--sidebar-width': '14rem' }"
  >
    <Sidebar class="h-full border-r">
      <SidebarContent class="py-3">
        <SidebarGroup v-for="(group, i) in groups" :key="group.label ?? i" class="py-1">
          <SidebarGroupLabel v-if="group.label">{{ group.label }}</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu :aria-label="t('common.sections')">
              <SidebarMenuItem v-for="item in group.items" :key="item.id">
                <SidebarMenuButton
                  :is-active="active === item.id"
                  :aria-current="active === item.id ? 'page' : undefined"
                  @click="active = item.id"
                >
                  <component :is="item.icon" aria-hidden="true" />
                  <span>{{ item.label }}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
    </Sidebar>
  </SidebarProvider>
</template>
