import type { Component } from 'vue'

export interface SectionNavItem<Id extends string> {
  id: Id
  label: string
  icon: Component
  /** Items sharing a group sit under one label; consecutive items only. */
  group?: string
}

/** The items under their labels, in order. */
export function groupSections<Id extends string>(items: SectionNavItem<Id>[]): { label?: string; items: SectionNavItem<Id>[] }[] {
  const out: { label?: string; items: SectionNavItem<Id>[] }[] = []
  for (const item of items) {
    const last = out[out.length - 1]
    if (last && last.label === item.group) last.items.push(item)
    else out.push({ label: item.group, items: [item] })
  }
  return out
}
