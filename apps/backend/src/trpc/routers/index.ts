import { router } from '../index'
import { authRouter } from './auth'
import { userRouter } from './user'
import { placeRouter } from './place'
import { fsRouter } from './fs'
import { trashRouter } from './trash'
import { groupRouter } from './group'
import { permissionRouter } from './permission'
import { tasksRouter } from './tasks'
import { containerRouter } from './container'
import { systemRouter } from './system'
import { vmRouter } from './vm'
import { storageRouter } from './storage'
import { updateRouter } from './update'
import { wallpaperRouter } from './wallpaper'
import { auditRouter } from './audit'
import { sharingRouter } from './sharing'
import { shareLinkRouter } from './shareLink'
import { catalogRouter } from './catalog'
import { alertRouter } from './alert'
import { notificationsRouter } from './notifications'
import { backupRouter } from './backup'
import { appsRouter } from './apps'
import { setupRouter } from './setup'
import { tlsRouter } from './tls'
import { telemetryRouter } from './telemetry'
import { networkRouter } from './network'
import { apiTokenRouter } from './apiToken'
import { agentActionRouter } from './agentAction'
import { assistantRouter } from './assistant'
import { dashboardRouter } from './dashboard'
import { widgetSourceRouter } from './widgetSource'
import { twoFactorRouter } from './twoFactor'
import { pushRouter } from './push'
import { loginPageRouter } from './loginPage'

export const appRouter = router({
  auth: authRouter,
  setup: setupRouter,
  user: userRouter,
  twoFactor: twoFactorRouter,
  push: pushRouter,
  loginPage: loginPageRouter,
  place: placeRouter,
  fs: fsRouter,
  trash: trashRouter,
  group: groupRouter,
  permission: permissionRouter,
  tasks: tasksRouter,
  container: containerRouter,
  apps: appsRouter,
  system: systemRouter,
  storage: storageRouter,
  vm: vmRouter,
  update: updateRouter,
  wallpaper: wallpaperRouter,
  audit: auditRouter,
  sharing: sharingRouter,
  shareLink: shareLinkRouter,
  catalog: catalogRouter,
  alert: alertRouter,
  notifications: notificationsRouter,
  backup: backupRouter,
  tls: tlsRouter,
  telemetry: telemetryRouter,
  network: networkRouter,
  apiToken: apiTokenRouter,
  agentAction: agentActionRouter,
  assistant: assistantRouter,
  dashboard: dashboardRouter,
  widgetSource: widgetSourceRouter,
})

export type AppRouter = typeof appRouter
