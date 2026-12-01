import type { CustomConfig } from './widget-custom'

// Ready-made sources: the address and header of an app's API (from the App
// Store catalog), or one of the server's read-only commands, with a widget to
// show it. A template whose app is installed takes the app's published port;
// the server reaches it on 127.0.0.1.

export interface SourceTemplate {
  id: string
  /** Name and hint of a catalog template, in the interface language; the
   *  server's own templates take theirs from the translations. */
  name?: string
  hint?: string
  /** The App Store app a catalog template is for. */
  appId?: string
  /** App names (as installed from the App Store) this template is for. */
  apps?: string[]
  kind: 'http' | 'command'
  port?: number
  path?: string
  command?: string
  header?: { name: string; prefix?: string }
  intervalSec: number
  trackPath?: string
  widget: Partial<CustomConfig>
}

// The server's own read-only commands. Templates for an app's API come from
// the App Store catalog (appTemplates), with the app.
export const TEMPLATES: SourceTemplate[] = [
  { id: 'cmdDf', kind: 'command', command: 'df', intervalSec: 300, widget: { display: 'list', value: 'count($1)', format: 'number', warn: '80', bad: '90', list: { path: '$1', label: '@.target', value: '@.used / @.size * 100', format: 'percent' } } },
  { id: 'cmdFailedUnits', kind: 'command', command: 'failed-units', intervalSec: 120, widget: { display: 'status', value: 'count($1)', format: 'number', warn: '1', bad: '1', caption: 'count($1)', captionFormat: 'number' } },
  { id: 'cmdDockerStats', kind: 'command', command: 'docker-stats', intervalSec: 60, widget: { display: 'list', value: 'count($1)', format: 'number', list: { path: '$1', label: '@.Name', value: '@.CPUPerc' } } },
  { id: 'cmdMdstat', kind: 'command', command: 'mdstat', intervalSec: 120, widget: { display: 'text', value: '$1.text', format: 'text' } },
  { id: 'cmdJournalErrors', kind: 'command', command: 'journal-errors', intervalSec: 300, widget: { display: 'list', value: 'count($1)', format: 'number', list: { path: '$1', label: '@.SYSLOG_IDENTIFIER', value: '@.MESSAGE' } } },
]

/** The template's address on the server, with the app's published port when it is installed. */
export function templateUrl(t: SourceTemplate, installedPort?: number): string {
  return `http://127.0.0.1:${installedPort ?? t.port}${t.path ?? '/'}`
}

/** A widget of the catalog, as the catalog router lists it. */
export interface CatalogWidget {
  id: string
  appId: string
  appName: string
  name: string
  hint: string
  port: number
  path: string
  header?: { name: string; prefix?: string }
  intervalSec: number
  trackPath?: string
  widget: Record<string, unknown>
  translations?: Record<string, { name: string; hint: string }>
}

/** The catalog's widgets as templates, named in the interface language when the catalog has it. */
export function appTemplates(widgets: CatalogWidget[], locale: string): SourceTemplate[] {
  return widgets.map(w => {
    const tr = w.translations?.[locale]
    return {
      id: `app:${w.appId}:${w.id}`, appId: w.appId, apps: [w.appId], name: tr?.name ?? w.name, hint: tr?.hint ?? w.hint,
      kind: 'http' as const, port: w.port, path: w.path, header: w.header, intervalSec: w.intervalSec, trackPath: w.trackPath,
      widget: w.widget as SourceTemplate['widget'],
    }
  })
}

/** The host port an installed app publishes the template's API on. */
export function installedPort(tp: SourceTemplate, ports: Array<{ hostPort: number; containerPort: number }> | undefined): number | undefined {
  return (ports ?? []).find(p => p.containerPort === tp.port)?.hostPort ?? ports?.[0]?.hostPort
}
