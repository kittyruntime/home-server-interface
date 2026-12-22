<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDownIcon, ImagesIcon, LayoutGridIcon, ListIcon } from '@lucide/vue'
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import Tip from '../ui/Tip.vue'
import { TILE_SIZES, useFilePrefs, type TileSize } from '../../lib/file-prefs'
import { VIEWS, type FileView } from '../../lib/folder-view'
import { useNarrow } from '../../lib/viewport'
import { SORT_CHOICES, choiceFor } from '../../lib/file-sort'

// How the folder is shown, in one toolbar button: the view, the order, the size
// of the pictures and hidden files (#196). The visible columns and the default
// view are in the display settings it opens.
defineOptions({ inheritAttrs: false })
defineProps<{ view: FileView }>()
const emit = defineEmits<{ 'update:view': [view: FileView]; 'openDisplaySettings': [] }>()
const ICONS = { list: ListIcon, grid: LayoutGridIcon, gallery: ImagesIcon }
const { t } = useI18n()
// A phone lists cards, without columns.
const narrow = useNarrow()
const { filePrefs, setFilePrefs, setSort } = useFilePrefs()

const choice = computed(() => choiceFor({ field: filePrefs.value.sortField, dir: filePrefs.value.sortDir }))

function choose(id: string) {
  const c = SORT_CHOICES.find(s => s.id === id)
  if (c) setSort(c.sort)
}
</script>

<template>
  <DropdownMenu>
    <!-- The tooltip wraps the trigger: a Button with its own tooltip is not the
         root element, so the menu would have nothing to anchor to. -->
    <Tip :text="t('files.display.title')">
      <DropdownMenuTrigger as-child>
        <Button variant="ghost" size="sm" :aria-label="t('files.display.title')"
          :class="['gap-1 px-2 text-base-content/70 data-[state=open]:bg-base-200 data-[state=open]:text-base-content', $attrs.class]">
          <component :is="ICONS[view]" aria-hidden="true" />
          <ChevronDownIcon class="hidden size-3 @xl:block" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
    </Tip>
    <DropdownMenuContent align="end" class="min-w-48">
      <DropdownMenuRadioGroup :model-value="view" :aria-label="t('files.display.title')" @update:model-value="v => emit('update:view', v as FileView)">
        <DropdownMenuRadioItem v-for="v in VIEWS" :key="v" :value="v">
          <component :is="ICONS[v]" class="opacity-70" aria-hidden="true" />{{ v === 'gallery' ? t('media.gallery') : t(`files.display.${v}`) }}
        </DropdownMenuRadioItem>
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      <DropdownMenuLabel>{{ t('files.sort.title') }}</DropdownMenuLabel>
      <DropdownMenuRadioGroup :model-value="choice" @update:model-value="choose">
        <DropdownMenuRadioItem v-for="c in SORT_CHOICES" :key="c.id" :value="c.id">{{ t(`files.sort.${c.id}`) }}</DropdownMenuRadioItem>
      </DropdownMenuRadioGroup>
      <template v-if="view !== 'list'">
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{{ t('media.tileSize') }}</DropdownMenuLabel>
        <DropdownMenuRadioGroup :model-value="filePrefs.tileSize" @update:model-value="v => setFilePrefs({ tileSize: v as TileSize })">
          <DropdownMenuRadioItem v-for="s in TILE_SIZES" :key="s" :value="s">{{ t(`media.size.${s}`) }}</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </template>
      <DropdownMenuSeparator />
      <DropdownMenuCheckboxItem :model-value="filePrefs.showHidden" @update:model-value="v => setFilePrefs({ showHidden: v })">
        {{ t('files.display.showHidden') }}
        <DropdownMenuShortcut class="pointer-coarse:hidden">Ctrl+H</DropdownMenuShortcut>
      </DropdownMenuCheckboxItem>
      <DropdownMenuItem v-if="view === 'list' && !narrow" class="pl-8" @select="emit('openDisplaySettings')">{{ t('files.display.visibleColumns') }}</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
