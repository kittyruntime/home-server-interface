import './setup'

// Runs every test file in turn, in one process: `pnpm test`, or
// `pnpm test volumes zfs` for some of them. A failed assertion stops the run.
const FILES = {
  'preferences': () => import('./preferences'),
  'catalog': () => import('./catalog'),
  'sessions': () => import('./sessions'),
  'stacks': () => import('./stacks'),
  'notification-rules': () => import('./notification-rules'),
  'alerts': () => import('./alerts'),
  'two-factor': () => import('./two-factor'),
  'storage-alerts': () => import('./storage-alerts'),
  'job-logs': () => import('./job-logs'),
  'notification-delivery': () => import('./notification-delivery'),
  'updates': () => import('./updates'),
  'health': () => import('./health'),
  'storage-plans': () => import('./storage-plans'),
  'app-plans': () => import('./app-plans'),
  'share-plans': () => import('./share-plans'),
  'volumes': () => import('./volumes'),
  'volume-plans': () => import('./volume-plans'),
  'notification-presets': () => import('./notification-presets'),
  'setup-assistant': () => import('./setup-assistant'),
  'config-backup': () => import('./config-backup'),
  'app-updates': () => import('./app-updates'),
  'https': () => import('./https'),
  'rate-limits': () => import('./rate-limits'),
  'backup-plans': () => import('./backup-plans'),
  'telemetry': () => import('./telemetry'),
  'maintenance': () => import('./maintenance'),
  'access-tokens': () => import('./access-tokens'),
  'assistant': () => import('./assistant'),
  'file-access': () => import('./file-access'),
  'audit-retention': () => import('./audit-retention'),
  'activity': () => import('./activity'),
  'smb-journal': () => import('./smb-journal'),
  'sharing': () => import('./sharing'),
  'monitor': () => import('./monitor'),
  'widgets': () => import('./widgets'),
  'worker': () => import('./worker'),
  'places': () => import('./places'),
  'sensors-snapshot': () => import('./sensors-snapshot'),
  'zfs': () => import('./zfs'),
  'removable-drives': () => import('./removable-drives'),
  'vms': () => import('./vms'),
  'access': () => import('./access'),
  'thumbnails': () => import('./thumbnails'),
  'whats-new': () => import('./whats-new'),
  'dashboard-files': () => import('./dashboard-files'),
  'proxy-routes': () => import('./proxy-routes'),
  'login-page': () => import('./login-page'),
  'alert-limits': () => import('./alert-limits'),
}

const wanted = process.argv.slice(2).filter(a => a !== '--')
const unknown = wanted.filter(name => !(name in FILES))
if (unknown.length) throw new Error(`No such test file: ${unknown.join(', ')}. Known: ${Object.keys(FILES).join(', ')}`)

for (const [name, load] of Object.entries(FILES)) {
  if (wanted.length && !wanted.includes(name)) continue
  try {
    await load()
  } catch (err) {
    console.error(`Failed in src/tests/${name}.ts`)
    throw err
  }
}
console.log(`Backend tests passed (${wanted.length || Object.keys(FILES).length} files)`)
