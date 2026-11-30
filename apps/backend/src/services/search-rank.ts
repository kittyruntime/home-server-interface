// The order of file names found for a query typed in the command palette:
// the exact name, then names starting with it, then the rest; shorter names
// first within each, then by path.

export type Found = { path: string; name: string; isDir: boolean; size: number; placeId: string; placeName: string }

function rank(name: string, q: string): number {
  const n = name.toLowerCase()
  if (n === q) return 0
  const base = n.replace(/\.[^.]*$/, '')
  if (base === q) return 1
  if (n.startsWith(q)) return 2
  if (n.split(/[\s._-]+/).some(w => w.startsWith(q))) return 3
  return 4
}

export function rankFound(query: string, found: Found[], max = 30): Found[] {
  const q = query.trim().toLowerCase()
  return [...found]
    .sort((a, b) => rank(a.name, q) - rank(b.name, q) || a.name.length - b.name.length || a.path.localeCompare(b.path))
    .slice(0, max)
}
