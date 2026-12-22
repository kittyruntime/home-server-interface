import { computed, ref } from 'vue'
import { trpc } from './trpc'
import { inheritedRights, rightsOf, withRights, type AccessGroup, type Permission, type Rights, type SubjectType } from './access'

// What the access screens (users, groups, places, permissions) share: moving
// from one to the other shows the last known state at once, then refreshes it.

export type AccessUser = Awaited<ReturnType<typeof trpc.user.list.query>>[number]
export type Place = Awaited<ReturnType<typeof trpc.place.list.query>>[number]
export type Group = AccessGroup & { createdAt: string | Date }

const users = ref<AccessUser[]>([])
const groups = ref<Group[]>([])
const places = ref<Place[]>([])
const perms = ref<Permission[]>([])
const loaded = ref(false)
const loadError = ref('')

/** Opens the page of a user, a group or a place, whatever the current section. */
export type AccessTarget = { section: 'users' | 'groups' | 'places'; id: string }
export const accessTarget = ref<AccessTarget | null>(null)

/** Takes the id asked for in this section, once. */
export function takeAccessTarget(section: AccessTarget['section']): string | null {
  if (accessTarget.value?.section !== section) return null
  const { id } = accessTarget.value
  accessTarget.value = null
  return id
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })

/** A user manager who is not an administrator only gets the users. */
async function load(isAdmin: boolean) {
  try {
    const [u, g, p, r] = await Promise.all([
      trpc.user.list.query(),
      isAdmin ? trpc.group.list.query() : [],
      isAdmin ? trpc.place.list.query() : [],
      isAdmin ? trpc.permission.list.query() : [],
    ])
    users.value = [...u].sort((a, b) => byName(a.username, b.username))
    groups.value = g as Group[]
    places.value = [...p].sort((a, b) => byName(a.name, b.name))
    perms.value = r
    loadError.value = ''
    loaded.value = true
  } catch (e) {
    loadError.value = (e as Error).message
  }
}

/** Shows the new rights at once; puts the former ones back when refused. */
async function setRights(type: SubjectType, subjectId: string, placeId: string, rights: Rights) {
  const before = rightsOf(perms.value, type, subjectId, placeId)
  perms.value = withRights(perms.value, type, subjectId, placeId, rights)
  try {
    const key = { placeId, subjectType: type, subjectId }
    if (rights.canRead) await trpc.permission.upsert.mutate({ ...key, ...rights })
    else await trpc.permission.remove.mutate(key)
  } catch (e) {
    perms.value = withRights(perms.value, type, subjectId, placeId, before)
    throw e
  }
}

async function setMember(groupId: string, userId: string, member: boolean) {
  const apply = (on: boolean) => {
    groups.value = groups.value.map(g => g.id !== groupId ? g : {
      ...g, members: [...g.members.filter(m => m.userId !== userId), ...(on ? [{ userId }] : [])],
    })
  }
  apply(member)
  try {
    await trpc.group.setMember.mutate({ id: groupId, userId, member })
  } catch (e) {
    apply(!member)
    throw e
  }
}

export function useAccess() {
  return {
    users, groups, places, perms, loaded, loadError, load, setRights, setMember,
    admins: computed(() => users.value.filter(u => u.isAdmin)),
    own: (type: SubjectType, subjectId: string, placeId: string) => rightsOf(perms.value, type, subjectId, placeId),
    inherited: (userId: string, placeId: string) => inheritedRights(perms.value, groups.value, userId, placeId),
  }
}
