// Who may do what in which place. Rights add up: a person has their own, plus
// those of each group they are in; an administrator has them all.

export const RIGHTS = ['canRead', 'canWrite', 'canDelete', 'canShare'] as const
export type Right = typeof RIGHTS[number]
export type Rights = Record<Right, boolean>
export type SubjectType = 'user' | 'group'
export type Permission = Rights & { placeId: string; subjectType: SubjectType; subjectId: string }
export interface AccessGroup { id: string; name: string; members: { userId: string }[] }

export const noRights = (): Rights => ({ canRead: false, canWrite: false, canDelete: false, canShare: false })
export const hasRights = (r: Rights) => RIGHTS.some(k => r[k])

/**
 * Turning one right on or off. The other ones need reading (the server checks
 * it first for each), so they bring it along, and nothing remains without it.
 */
export function toggleRight(current: Rights, right: Right): Rights {
  const next = { canRead: current.canRead, canWrite: current.canWrite, canDelete: current.canDelete, canShare: current.canShare }
  next[right] = !next[right]
  if (right === 'canRead') return next.canRead ? next : noRights()
  if (next[right]) next.canRead = true
  return next
}

export function rightsOf(perms: readonly Permission[], type: SubjectType, subjectId: string, placeId: string): Rights {
  const p = perms.find(x => x.subjectType === type && x.subjectId === subjectId && x.placeId === placeId)
  return p ? { canRead: p.canRead, canWrite: p.canWrite, canDelete: p.canDelete, canShare: p.canShare } : noRights()
}

/** What a person gets in a place from their groups, and which groups give it. */
export function inheritedRights(perms: readonly Permission[], groups: readonly AccessGroup[], userId: string, placeId: string): { rights: Rights; via: string[] } {
  const rights = noRights()
  const via: string[] = []
  for (const g of groups) {
    if (!g.members.some(m => m.userId === userId)) continue
    const given = rightsOf(perms, 'group', g.id, placeId)
    if (!hasRights(given)) continue
    via.push(g.name)
    for (const k of RIGHTS) rights[k] ||= given[k]
  }
  return { rights, via }
}

/** The permissions with one subject's rights in a place replaced (none: removed). */
export function withRights(perms: readonly Permission[], type: SubjectType, subjectId: string, placeId: string, rights: Rights): Permission[] {
  const others = perms.filter(p => !(p.subjectType === type && p.subjectId === subjectId && p.placeId === placeId))
  return hasRights(rights) ? [...others, { ...rights, placeId, subjectType: type, subjectId }] : others
}

/** A list this long gets a search field: below, everything is in sight. */
export const SEARCH_FROM = 8
