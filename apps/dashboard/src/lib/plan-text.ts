import templates from '../i18n/locales/en/planText.ts'
import { tr } from './tr.ts'

// The steps of a plan are worded by the server, in English: they are also what
// the audit log and an AI assistant read. The dashboard says the ones it knows
// in the interface's language, by the English text itself; others show as sent.

// What a placeholder stands for. Most are one word, or a list of them.
const ANYTHING = new Set(['text', 'name', 'names', 'size', 'date', 'disk'])
const shape = (name: string) => (ANYTHING.has(name) ? '.+?' : name === 'path' ? '\\/.*?' : /^(n|start|end)$/.test(name) ? '\\d+' : '\\S+(?:, \\S+)*')

function pattern(template: string): RegExp {
  const body = template.split(/(\{\w+\})/).map(part => {
    const name = /^\{(\w+)\}$/.exec(part)?.[1]
    return name ? `(?<${name}>${shape(name)})` : part.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  }).join('')
  return new RegExp(`^${body}$`)
}

// The most precise first: "Stop mounting X at boot" before "Stop mounting X".
let patterns: [key: string, pattern: RegExp][] | null = null
const literal = (template: string) => template.replace(/\{\w+\}/g, '').length
const known = () => patterns ??= Object.entries(templates)
  .sort(([, a], [, b]) => literal(b) - literal(a))
  .map(([key, template]) => [key, pattern(template)])

export function planTextKey(summary: string): string | null {
  return known().find(([, re]) => re.test(summary))?.[0] ?? null
}

export function planText(summary: string): string {
  for (const [key, re] of known()) {
    const m = re.exec(summary)
    if (m) return tr(`planText.${key}`, summary, { ...m.groups })
  }
  return summary
}
