<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { parseReleaseNotes, type Block } from '../lib/release-notes'

/* Minimal, dependency-free renderer for the subset of Markdown that shows up in
   our GitHub release notes: headings, bullet lists, bold, inline code and links.
   Everything is rendered through Vue text interpolation (never v-html) and only
   http(s) links are kept, so the release body cannot inject markup. */

const props = defineProps<{
  source: string
  /** Larger text, where the notes are what one came to read. */
  comfortable?: boolean
}>()
const { t: tr } = useI18n()

// The changelog's own section names, in the interface's language.
const SECTIONS = ['Added', 'Changed', 'Deprecated', 'Removed', 'Fixed', 'Security']
function heading(b: Block): string | null {
  const only = b.children.length === 1 && b.children[0]?.t === 'text' ? b.children[0].v : ''
  return SECTIONS.includes(only) ? tr(`whatsNew.section.${only.toLowerCase()}`) : null
}

const blocks = computed(() => parseReleaseNotes(props.source))
</script>

<template>
  <div class="space-y-1.5">
    <template v-for="(b, i) in blocks" :key="i">
      <!-- Heading -->
      <p v-if="b.k === 'h'" class="text-2xs font-semibold uppercase tracking-caps text-base-content/70 mt-3 first:mt-0">
        <template v-if="heading(b)">{{ heading(b) }}</template>
        <template v-for="(t, j) in b.children" v-else :key="j">
          <a v-if="t.t === 'link'" :href="t.href" target="_blank" rel="noopener noreferrer" class="text-primary hover:underline">{{ t.v }}</a>
          <code v-else-if="t.t === 'code'" class="font-mono text-[0.95em] px-1 py-0.5 rounded bg-base-200 text-base-content/80">{{ t.v }}</code>
          <strong v-else-if="t.t === 'bold'" class="font-semibold text-base-content/80">{{ t.v }}</strong>
          <template v-else>{{ t.v }}</template>
        </template>
      </p>

      <!-- List item -->
      <div v-else-if="b.k === 'li'" lang="en" :class="['flex gap-2 leading-relaxed text-base-content/80', comfortable ? 'text-sm' : 'text-xs']">
        <span class="select-none text-base-content/70" aria-hidden="true">•</span>
        <span>
          <template v-for="(t, j) in b.children" :key="j">
            <a v-if="t.t === 'link'" :href="t.href" target="_blank" rel="noopener noreferrer" class="text-primary hover:underline">{{ t.v }}</a>
            <code v-else-if="t.t === 'code'" class="font-mono text-[0.95em] px-1 py-0.5 rounded bg-base-200 text-base-content/80">{{ t.v }}</code>
            <strong v-else-if="t.t === 'bold'" class="font-semibold text-base-content">{{ t.v }}</strong>
            <template v-else>{{ t.v }}</template>
          </template>
        </span>
      </div>

      <!-- Paragraph -->
      <p v-else lang="en" :class="['leading-relaxed text-base-content/80', comfortable ? 'text-sm' : 'text-xs']">
        <template v-for="(t, j) in b.children" :key="j">
          <a v-if="t.t === 'link'" :href="t.href" target="_blank" rel="noopener noreferrer" class="text-primary hover:underline">{{ t.v }}</a>
          <code v-else-if="t.t === 'code'" class="font-mono text-[0.95em] px-1 py-0.5 rounded bg-base-200 text-base-content/80">{{ t.v }}</code>
          <strong v-else-if="t.t === 'bold'" class="font-semibold text-base-content/80">{{ t.v }}</strong>
          <template v-else>{{ t.v }}</template>
        </template>
      </p>
    </template>
  </div>
</template>
