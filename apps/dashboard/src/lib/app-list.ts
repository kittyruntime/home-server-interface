export interface AppListItem {
  name: string
  status: string
  issues?: unknown[]
  pendingApply?: boolean
  drifted?: boolean
  app?: { image?: string | null; ports?: Array<{ hostPort: number; containerPort: number }> } | null
}

/** The state an app shows: "degraded" when it runs with a container in
 *  trouble, "error" when it is down because of one. */
export function appState(app: { status: string; issues?: unknown[] }): string {
  if (!app.issues?.length || (app.status !== 'running' && app.status !== 'stopped')) return app.status
  return app.status === 'running' ? 'degraded' : 'error'
}

export function summarizeApps<T extends Pick<AppListItem, 'status' | 'issues' | 'pendingApply' | 'drifted'>>(apps: T[]) {
  return apps.reduce((counts, app) => {
    const state = appState(app)
    if (state === 'degraded' || state === 'error') counts.trouble++
    if (app.status === 'running') counts.running++
    if (app.status === 'stopped') counts.stopped++
    if (app.pendingApply || app.drifted) counts.pending++
    return counts
  }, { running: 0, stopped: 0, pending: 0, trouble: 0 })
}

export function filterApps<T extends AppListItem>(apps: T[], query: string): T[] {
  const normalized = query.trim().toLocaleLowerCase()
  if (!normalized) return apps
  return apps.filter(app => [
    app.name,
    app.app?.image ?? '',
    ...(app.app?.ports ?? []).map(port => `${port.hostPort} ${port.containerPort} ${port.hostPort}:${port.containerPort}`),
  ].some(value => value.toLocaleLowerCase().includes(normalized)))
}
