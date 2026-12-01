// The App Store's catalog lives in its own repository
// (kittyruntime/home-server-interface-apps), which publishes a signed index.
// This package holds what HSI needs to read it: the manifest format, the
// index parser and the signing key. No app data.
export { zAppManifest, resolveSettingRefs, type AppManifest } from './manifest'
export { CATALOG_INDEX_SCHEMA, MIN_CATALOG_VERSION, parseCatalogIndex, type CatalogIndex } from './remote'
export { CATALOG_SIGNING_PUBLIC_KEY, CATALOG_URL, DEV_CATALOG_KEY_FINGERPRINT } from './signing'
export { zAppWidget, zAppWidgets, type AppWidget } from './widgets'
