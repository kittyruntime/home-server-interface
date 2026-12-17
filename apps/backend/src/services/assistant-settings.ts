import { prisma } from '@app/database'
import { decryptSecret, encryptSecret } from './secrets'

// The built-in assistant's settings: which model it talks to, with which key,
// and who may use it. A single row, set by an administrator. The API key is
// encrypted at rest and never leaves the server.

export const ASSISTANT_PROVIDERS = {
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', needsKey: true },
  openai: { baseUrl: 'https://api.openai.com/v1', needsKey: true },
  anthropic: { baseUrl: 'https://api.anthropic.com/v1', needsKey: true },
  mistral: { baseUrl: 'https://api.mistral.ai/v1', needsKey: true },
  ollama: { baseUrl: 'http://127.0.0.1:11434/v1', needsKey: false },
  custom: { baseUrl: '', needsKey: false },
} as const
export type AssistantProvider = keyof typeof ASSISTANT_PROVIDERS

export type AssistantAccess = 'admins' | 'everyone'

export interface AssistantConfig {
  enabled: boolean
  provider: AssistantProvider
  baseUrl: string
  apiKey: string | null
  model: string
  access: AssistantAccess
  readOnly: boolean
  dailyTokenLimit: number | null
  /** Models users may pick besides the default one. */
  models: string[]
  /** What the administrator tells the assistant about this NAS. */
  instructions: string
}

export const ASSISTANT_INSTRUCTIONS_MAX = 2000

/** What one user chose for their own assistant, within what the administrator allows. */
export interface AssistantProfile {
  /** Empty: the default model. */
  model: string
  instructions: string
  readOnly: boolean
}

type Row = {
  enabled: boolean; provider: string; baseUrl: string; apiKey: string | null; model: string; access: string
  readOnly: boolean; dailyTokenLimit: number | null; models: string; instructions: string
}

function parseModels(s: string | undefined): string[] {
  try {
    const v: unknown = JSON.parse(s ?? '[]')
    return Array.isArray(v) ? v.filter((m): m is string => typeof m === 'string') : []
  } catch { return [] }
}

function fromRow(row: Row | null): AssistantConfig {
  const provider = (row?.provider ?? 'openrouter') in ASSISTANT_PROVIDERS ? (row?.provider ?? 'openrouter') as AssistantProvider : 'custom'
  let apiKey: string | null = null
  if (row?.apiKey) {
    try { apiKey = decryptSecret(row.apiKey) } catch { apiKey = null }
  }
  return {
    enabled: row?.enabled ?? false,
    provider,
    baseUrl: row?.baseUrl ?? ASSISTANT_PROVIDERS.openrouter.baseUrl,
    apiKey,
    model: row?.model ?? '',
    access: row?.access === 'everyone' ? 'everyone' : 'admins',
    readOnly: row?.readOnly ?? false,
    dailyTokenLimit: row?.dailyTokenLimit ?? null,
    models: parseModels(row?.models),
    instructions: row?.instructions ?? '',
  }
}

/** The default model first, then the others the administrator allows: unique, no blanks. */
export function allowedModels(config: AssistantConfig): string[] {
  const out: string[] = []
  for (const m of [config.model, ...config.models]) {
    const id = m.trim()
    if (id && !out.includes(id)) out.push(id)
  }
  return out
}

/** The settings a turn runs with: the user's choices, never beyond what the administrator allows. */
export function effectiveAssistant(config: AssistantConfig, profile: AssistantProfile | null) {
  const wanted = profile?.model.trim() ?? ''
  return {
    model: wanted && allowedModels(config).includes(wanted) ? wanted : (allowedModels(config)[0] ?? ''),
    readOnly: config.readOnly || !!profile?.readOnly,
    nasContext: config.instructions,
    userInstructions: profile?.instructions ?? '',
  }
}

/** A value the caller sent that the settings refuse (too long, a model not allowed). */
export class AssistantInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AssistantInputError'
  }
}

type Db = Pick<typeof prisma, 'assistantProfile' | 'assistantSettings' | 'assistantUsage'>

/** Trimmed, unique, without blanks and without the default model (which is always allowed). */
export function normalizeModels(models: string[], defaultModel: string): string[] {
  const out: string[] = []
  const def = defaultModel.trim()
  for (const m of models) {
    const id = m.trim()
    if (id && id !== def && !out.includes(id)) out.push(id)
  }
  return out
}

export async function loadAssistantProfile(userId: string, db: Db = prisma): Promise<AssistantProfile | null> {
  const row = await db.assistantProfile.findUnique({ where: { userId } })
  return row ? { model: row.model, instructions: row.instructions, readOnly: row.readOnly } : null
}

export async function saveAssistantProfile(userId: string, input: AssistantProfile, config: AssistantConfig, db: Db = prisma): Promise<void> {
  if (input.instructions.length > ASSISTANT_INSTRUCTIONS_MAX) throw new AssistantInputError(`Instructions are limited to ${ASSISTANT_INSTRUCTIONS_MAX} characters`)
  const allowed = allowedModels(config)
  const model = input.model.trim()
  if (model && !allowed.includes(model)) throw new AssistantInputError('This model is not available')
  const data = { model: model === allowed[0] ? '' : model, instructions: input.instructions, readOnly: input.readOnly }
  await db.assistantProfile.upsert({ where: { userId }, create: { userId, ...data }, update: data })
}

export async function loadAssistantConfig(db: Db = prisma): Promise<AssistantConfig> {
  return fromRow(await db.assistantSettings.findUnique({ where: { id: 1 } }))
}

/** Settings as the dashboard sees them: whether a key is set, never the key. */
export async function assistantSettingsView() {
  const row = await prisma.assistantSettings.findUnique({ where: { id: 1 } })
  const config = fromRow(row)
  return {
    enabled: config.enabled,
    provider: config.provider,
    baseUrl: config.baseUrl,
    model: config.model,
    access: config.access,
    readOnly: config.readOnly,
    dailyTokenLimit: config.dailyTokenLimit,
    instructions: config.instructions,
    models: config.models,
    keySet: !!row?.apiKey,
    // A key that no longer decrypts (HSI_SECRETS_KEY changed): enter it again.
    keyUnreadable: !!row?.apiKey && config.apiKey === null,
  }
}

export interface AssistantSettingsInput {
  enabled: boolean
  provider: AssistantProvider
  baseUrl: string
  model: string
  access: AssistantAccess
  readOnly: boolean
  dailyTokenLimit: number | null
  instructions: string
  models: string[]
  /** undefined: keep the stored key; null: remove it. */
  apiKey?: string | null
}

export async function saveAssistantSettings(input: AssistantSettingsInput) {
  if (input.instructions.length > ASSISTANT_INSTRUCTIONS_MAX) throw new AssistantInputError(`Instructions are limited to ${ASSISTANT_INSTRUCTIONS_MAX} characters`)
  const apiKey = input.apiKey === undefined ? undefined : input.apiKey === null ? null : encryptSecret(input.apiKey)
  const data = {
    enabled: input.enabled, provider: input.provider, baseUrl: input.baseUrl.replace(/\/+$/, ''),
    model: input.model, access: input.access, readOnly: input.readOnly, dailyTokenLimit: input.dailyTokenLimit,
    instructions: input.instructions, models: JSON.stringify(normalizeModels(input.models, input.model)),
    ...(apiKey !== undefined && { apiKey }),
  }
  await prisma.assistantSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data })
}

/** Whether the configuration can reach a model at all. */
export function assistantReady(config: AssistantConfig): boolean {
  if (!config.enabled || !config.model || !config.baseUrl) return false
  return !ASSISTANT_PROVIDERS[config.provider].needsKey || !!config.apiKey
}

/** Whether this account may use the assistant. */
export function assistantAllowed(config: AssistantConfig, user: { isAdmin: boolean }): boolean {
  return assistantReady(config) && (config.access === 'everyone' || user.isAdmin)
}

/** Today, as the daily limit counts it (UTC). */
export function usageDay(now = new Date()): string {
  return now.toISOString().slice(0, 10)
}

export async function tokensUsedToday(userId: string, db: Db = prisma): Promise<number> {
  const row = await db.assistantUsage.findUnique({ where: { userId_day: { userId, day: usageDay() } } })
  return row?.tokens ?? 0
}

export async function recordUsage(userId: string, conversationId: string, tokens: number) {
  if (tokens <= 0) return
  const day = usageDay()
  await prisma.assistantUsage.upsert({
    where: { userId_day: { userId, day } },
    create: { userId, day, tokens },
    update: { tokens: { increment: tokens } },
  })
  await prisma.assistantConversation.update({ where: { id: conversationId }, data: { tokens: { increment: tokens } } }).catch(() => {})
}
