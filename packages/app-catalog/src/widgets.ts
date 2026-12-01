import { z } from 'zod'

// Ready-made dashboard widgets for an app's own API, published by the catalog
// repository beside the apps (apps/<id>/widgets.json, the index's top-level
// "widgets"). An HSI that does not know them ignores them, and an app's entry
// stays valid either way.

const zFormat = z.enum(['number', 'percent', 'bytes', 'bitrate', 'duration', 'date', 'text', 'bool'])
const zExpr = z.string().min(1).max(300)
const zText = z.string().min(1).max(300)

export const zAppWidget = z.object({
  /** Unique within the app. */
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  name: z.string().min(1).max(80),
  /** What to set up in the app first (an API key...), shown with the form. */
  hint: zText,
  /** Container port of the API; the app's web port when absent. */
  port: z.number().int().min(1).max(65535).optional(),
  path: z.string().startsWith('/').max(300),
  /** The header the API key goes in, and what comes before it ("Bearer "). */
  header: z.object({ name: z.string().regex(/^[A-Za-z0-9-]{1,64}$/), prefix: z.string().max(20).optional() }).strict().optional(),
  intervalSec: z.number().int().min(30).max(86_400),
  trackPath: z.string().max(100).optional(),
  widget: z.object({
    display: z.enum(['number', 'gauge', 'chart', 'status', 'list', 'text']),
    value: zExpr,
    format: zFormat,
    caption: zExpr.optional(),
    captionFormat: zFormat.optional(),
    min: z.string().max(40).optional(),
    max: z.string().max(40).optional(),
    warn: z.string().max(40).optional(),
    bad: z.string().max(40).optional(),
    list: z.object({ path: zExpr, label: zExpr, value: zExpr, format: zFormat.optional() }).strict().optional(),
  }).strict(),
  /** The name and hint in other languages, by language code. */
  translations: z.record(z.string().regex(/^[a-z]{2}$/), z.object({ name: z.string().min(1).max(80), hint: zText }).strict()).optional(),
}).strict()

export const zAppWidgets = z.array(zAppWidget).max(5)

export type AppWidget = z.infer<typeof zAppWidget>
