import { watchEffect } from 'vue'
import { i18n } from '.'
import { APP_LABEL, type AppId } from '../lib/desktop'
import { NAV_TEXT, SECTION_LABELS, type StorageSection } from '../lib/storage-nav'
import { setTranslator } from '../lib/tr'
import { LOADING } from '../lib/loading'
import { ROLE_LABELS } from '../components/storage/disk-list'

// Names kept in plain modules (shared with tests run outside the browser),
// put in the interface language whenever it changes.
const APPS: Record<AppId, string> = {
  'files': 'files', 'apps': 'apps', 'settings': 'settings', 'storage': 'storage',
  'monitor': 'monitor', 'vms': 'vms', 'sharing': 'sharing', 'assistant': 'assistant', 'file-preview': 'filePreview', 'activity': 'activity',
}

watchEffect(() => {
  // The texts load on demand (i18n/index.ts): wait for them, this effect runs
  // again once they are in.
  if (!i18n.global.te('apps.files')) return
  const t = i18n.global.t
  for (const [id, key] of Object.entries(APPS)) APP_LABEL[id as AppId] = t(`apps.${key}`)
  for (const s of Object.keys(SECTION_LABELS) as StorageSection[]) SECTION_LABELS[s] = t(`storage.nav.${s}`)
  NAV_TEXT.createVolume = t('storage.createVolume')
  NAV_TEXT.import = t('storage.importPools')
  for (const k of Object.keys(LOADING) as (keyof typeof LOADING)[]) LOADING[k] = t(`lib.loading.${k}`)
  for (const r of Object.keys(ROLE_LABELS) as (keyof typeof ROLE_LABELS)[]) ROLE_LABELS[r] = t(`storage.roles.${r}`)
})

// Plain modules ask through lib/tr: the message when this language has it,
// else their English text.
setTranslator((key, english, params, plural) => !i18n.global.te(key) ? english
  : plural === undefined ? i18n.global.t(key, params ?? {}) : i18n.global.t(key, params ?? {}, plural))
