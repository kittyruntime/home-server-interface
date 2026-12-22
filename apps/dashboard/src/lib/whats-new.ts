import { trpc } from './trpc'

export type WhatsNew = Pick<Awaited<ReturnType<typeof trpc.update.whatsNew.query>>, 'current' | 'releases' | 'more'>

/**
 * What an update brought that this administrator has not been shown, or null.
 * It is recorded on the account before it shows: closing it, reloading or
 * another browser never brings it back, and a server that cannot record it
 * shows nothing rather than the same thing at every load.
 */
export async function takeWhatsNew(api: Pick<typeof trpc, 'update' | 'user'> = trpc): Promise<WhatsNew | null> {
  try {
    const news = await api.update.whatsNew.query()
    if (news.settle) await api.user.updatePreferences.mutate({ whatsNewSeen: news.current })
    return news.releases.length ? news : null
  } catch {
    return null
  }
}
