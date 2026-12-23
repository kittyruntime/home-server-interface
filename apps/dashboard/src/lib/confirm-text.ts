// Typed confirmation of a destructive plan: the exact name, spaces around ignored.
import { tr } from './tr.ts'
export function confirmMatches(typed: string, expected: string): boolean {
  return expected !== '' && typed.trim() === expected
}

// The line a removal review opens with: what is lost.
export function removeNotice(name: string, used?: string): string {
  return used ? tr('texts.eraseAmount', `The ${used} of data on ${name} will be erased.`, { p0: used, p1: name }) : tr('texts.eraseAll', `The data on ${name} will be erased.`, { p0: name })
}
