import { tr } from './tr.ts'
// Audit log actions in words, shared by the audit log and the activity of
// storage objects.
export function actionLabel(action: string): string {
  const map: Record<string, string> = {
    'auth.login':                   'Login',
    'auth.logout':                  'Logout',
    'fs.delete':                    'Delete file',
    'fs.mkdir':                     'Create folder',
    'fs.touch':                     'Create file',
    'fs.rename':                    'Rename',
    'fs.move':                      'Move',
    'fs.copy':                      'Copy',
    // Legacy `system.*` keys: storage mutations were logged under those paths before
    // the router split, and historical audit rows keep their original action string.
    'system.formatDisk':            'Format disk',
    'system.mountDevice':           'Mount device',
    'system.umountDevice':          'Unmount device',
    'system.initPartitionTable':    'Init partition table',
    'system.createPartition':       'Create partition',
    'system.deletePartition':       'Delete partition',
    'system.createRaid':            'Create RAID array',
    'system.stopRaid':              'Stop RAID',
    'system.createPv':              'Create PV',
    'system.createVg':              'Create VG',
    'system.createLv':              'Create logical volume',
    'system.removeLv':              'Remove LV',
    'system.removeVg':              'Remove VG',
    'storage.formatDisk':           'Format disk',
    'storage.mountDevice':          'Mount device',
    'storage.umountDevice':         'Unmount device',
    'storage.initPartitionTable':   'Init partition table',
    'storage.createPartition':      'Create partition',
    'storage.deletePartition':      'Delete partition',
    'alert.clear':                  'Clear alert',
    'alert.clearAll':               'Clear all alerts',
    'system.processEnd':            'End process',
    'storage.createRaid':           'Create RAID array',
    'storage.stopRaid':             'Stop RAID',
    'storage.createPv':             'Create PV',
    'storage.createVg':             'Create VG',
    'storage.createLv':             'Create logical volume',
    'storage.removeLv':             'Remove LV',
    'storage.removeVg':             'Remove VG',
    'user.create':                  'Create user',
    'user.update':                  'Update user',
    'user.delete':                  'Delete user',
    'user.changePassword':          'Change password',
    'container.create':             'Create container',
    'container.delete':             'Delete container',
    'container.start':              'Start container',
    'container.stop':               'Stop container',
    'container.restart':            'Restart container',
    'container.app.create':         'Create container app',
    'container.app.update':         'Update container app',
    'container.app.execute':        'Apply container stack',
    'container.app.saveRaw':        'Edit container compose file',
    'container.app.remove':         'Remove container app',
    'catalog.install':              'Install app from catalog',
    'catalog.addCatalog':           'Add an App Store catalog',
    'catalog.removeCatalog':        'Remove an App Store catalog',
    'place.create':                 'Create place',
    'place.delete':                 'Delete place',
    'place.setIcon':                'Change place icon',
    'loginPage.set':                'Change the sign-in page',
    'telemetry.setEnabled':         'Turn telemetry on or off',
    'network.confirm':              'Keep the new network settings',
    'network.rollback':             'Undo the network change',
    'role.create':                  'Create role',
    'role.delete':                  'Delete role',
    'update.trigger':               'Trigger update',
    'update.restart':               'Restart HSI',
    'update.rebootHost':            'Reboot server',
    'system.configBackup':          'Export configuration backup',
    'backup.runNow':                'Run data backup',
    'backup.checkNow':              'Check backup repository',
    'backup.password':              'Reveal backup repository password',
    'backup.dismissMigration':      'Dismiss unmigrated backup plans',
    'apps.plan':                    'Preview app change',
    'apps.execute':                 'Apply app change',
    'files.upload':                 'Upload file',
    'fs.chmod':                     'Change permissions',
    'fs.chown':                     'Change owner',
    'notifications.connectors.create': 'Create notification connector',
    'notifications.markAllRead':    'Mark notifications read',
    'notifications.renderPreview':  'Preview notification',
    'notifications.rules.update':   'Update notification rule',
    'notifications.testConnector':  'Test notification connector',
    'storage.plan':                 'Preview storage change',
    'storage.execute':              'Apply storage change',
    'storage.failRaidMember':       'Mark RAID disk as failed',
    'storage.runMaintenanceNow':    'Run disk checks now',
    'storage.volumePlan':           'Preview new volume',
    'storage.volumeApply':          'Create volume',
    'storage.volumeRemovePlan':     'Preview volume removal',
    'storage.volumeRemoveApply':    'Remove volume',
    'update.execute':               'Install update',
    'update.check':                 'Check for updates',
    'user.updatePreferences':       'Update preferences',
    // AI assistants (#138): their tokens, and what they read.
    'apiToken.create':             'Create access token',
    'apiToken.revoke':             'Revoke access token',
    'fs.readText':                 'Read file',
    'fs.search':                   'Search files',
    'container.logs':              'Read app logs',
    'agentAction.request':         'AI assistant request',
    'agentAction.approve':         'Approve AI request',
    'agentAction.reject':          'Reject AI request',
    'place.rename':                'Rename place',
    'assistant.saveSettings':      'Change AI assistant settings',
    'assistant.testSettings':      'Check AI provider',
    'assistant.setExcludedPlaces': 'Change Places closed to AI',
    'assistant.deleteConversation': 'Delete AI conversation',
    'setup.createAdmin':            'Create the administrator',
    // Entries logged before these procedures were renamed from apply to execute.
    'container.app.apply':          'Apply container stack',
    'apps.apply':                   'Apply app change',
    'storage.apply':                'Apply storage change',
    'update.apply':                 'Install update',
  }
  const label = map[action]
  return label ? tr(`lib.audit.${action.replace(/\./g, '_')}`, label) : humanize(action)
}

// An action without a label yet, in words: "widgets.resetLayout" reads
// "Widgets: reset layout".
function humanize(action: string): string {
  const words = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
  const parts = action.split('.')
  const last = words(parts.pop() ?? '')
  const head = parts.length ? words(parts.join(' ')) : ''
  const text = head ? `${head}: ${last}` : last
  return text.charAt(0).toUpperCase() + text.slice(1)
}

export type AuditCategory = 'auth' | 'fs' | 'system' | 'admin' | 'other'

export function actionCategory(action: string): AuditCategory {
  if (action.startsWith('auth.'))     return 'auth'
  if (action.startsWith('fs.') || action.startsWith('files.')) return 'fs'
  if (action.startsWith('system.') || action.startsWith('storage.'))   return 'system'
  if (action.startsWith('user.') || action.startsWith('role.') ||
      action.startsWith('place.') || action.startsWith('container.') || action.startsWith('apps.') ||
      action.startsWith('catalog.') || action.startsWith('update.'))   return 'admin'
  return 'other'
}

export const categoryClass: Record<AuditCategory, string> = {
  auth:   'bg-info/10 text-info border-info/20',
  fs:     'bg-secondary/10 text-secondary border-secondary/20',
  system: 'bg-warning/10 text-warning border-warning/20',
  admin:  'bg-primary/10 text-primary border-primary/20',
  other:  'bg-base-200 text-base-content/70 border-base-300',
}
