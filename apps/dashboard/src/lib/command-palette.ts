// The command palette (Ctrl+K, Cmd+K, or / outside a text field): apps,
// sections of Settings and Storage, a few tasks, and file names. Pure parts
// here; the component lists them and runs the one picked.

export type CommandGroup = 'apps' | 'settings' | 'storage' | 'actions'

/** Where a command leads: an app, and a section of it. */
export type CommandTarget = { app: string; section?: string }

export interface Command {
  id: string
  group: CommandGroup
  label: string
  /** Other words it is found by (in the interface language). */
  keywords: string[]
  target: CommandTarget
}

/** Lower case, without accents: a word with an accent is found without it. */
export function fold(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
}

/**
 * The commands every word of the query is found in (its label or keywords),
 * those whose label starts with the query first. An empty query keeps all.
 */
export function filterCommands(query: string, commands: Command[]): Command[] {
  const words = fold(query).split(/\s+/).filter(Boolean)
  if (!words.length) return commands
  const q = words.join(' ')
  const scored: Array<{ c: Command; score: number; i: number }> = []
  commands.forEach((c, i) => {
    const label = fold(c.label)
    const hay = `${label} ${c.keywords.map(fold).join(' ')}`
    if (!words.every(w => hay.includes(w))) return
    const score = label.startsWith(q) ? 0 : label.split(/\s+/).some(w => w.startsWith(words[0]!)) ? 1 : label.includes(words[0]!) ? 2 : 3
    scored.push({ c, score, i })
  })
  return scored.sort((a, b) => a.score - b.score || a.i - b.i).map(s => s.c)
}

/** Whether the focus is somewhere a "/" types a character. */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean; type?: string } | null
  if (!el || !el.tagName) return false
  if (el.isContentEditable) return true
  if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true
  if (el.tagName !== 'INPUT') return false
  return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file'].includes(el.type ?? 'text')
}

/** Whether a key press opens the palette. */
export function paletteShortcut(e: KeyboardEvent, typing: boolean): boolean {
  if (e.altKey || e.shiftKey) return false
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') return true
  return e.key === '/' && !e.ctrlKey && !e.metaKey && !typing
}
