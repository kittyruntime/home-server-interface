import { ref } from 'vue'
import { showAppsView } from './apps-view'

// After an App Store install, HSI shows the new app in its Apps section
// instead of opening it (#36): the shell switches to Apps, and the app list
// scrolls to the app, marks it and follows its start once it is listed.

/** Name of the app to show; cleared by the app list once shown. */
export const pendingAppFocus = ref<string | null>(null)

export function focusNewApp(name: string): void {
  showAppsView('installed')
  pendingAppFocus.value = name
}

/** The listed app matching the pending request, or null while it is not listed yet. */
export function appToFocus<T extends { name: string }>(pending: string | null, apps: T[]): T | null {
  if (!pending) return null
  return apps.find(a => a.name === pending) ?? null
}

// A place's properties lead to its access settings (#194): the shell opens
// Settings > Permissions, which expands that place and clears the request.

/** Id of the place whose access settings to show; cleared once shown. */
export const pendingPlaceAccess = ref<string | null>(null)

export function focusPlaceAccess(placeId: string): void {
  pendingPlaceAccess.value = placeId
}

// Another app asks for a Settings section (the Activity panel's settings link):
// the shell opens Settings on it and clears the request.

export type SettingsFocus = 'notifications'
export const pendingSettings = ref<SettingsFocus | null>(null)

export function focusSettings(section: SettingsFocus): void {
  pendingSettings.value = section
}

// A task notification opens the folder it is about: the shell opens the file
// manager (a new window on the desktop), which takes the request when it
// mounts, or at once when it is already the open app.

export const pendingFolder = ref<string | null>(null)

export function focusFolder(path: string): void {
  pendingFolder.value = path
}

/** The folder to open, cleared: only one file manager opens it. */
export function takeFolderFocus(): string | null {
  const path = pendingFolder.value
  pendingFolder.value = null
  return path
}

// A dashboard widget opens the app it is about (and a Settings section): the
// shell opens it as a window on the desktop, or switches to it elsewhere.

export type AppRequest = { app: string; section?: string }
export const pendingApp = ref<AppRequest | null>(null)

export function requestApp(app: string, section?: string): void {
  pendingApp.value = { app, section }
}

// The command palette asks for a section of Storage: the Storage panel opens
// it when it mounts, or at once when it is open, and clears the request.

export const pendingStorageSection = ref<string | null>(null)

export function focusStorageSection(section: string): void {
  pendingStorageSection.value = section
  requestApp('storage')
}
