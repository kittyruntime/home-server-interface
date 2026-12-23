// Translation hook for plain modules (shared with tests run outside the
// browser): they say tr(key, englishText, params) and stay English until the
// app connects them to vue-i18n (i18n/labels.ts).
export type Params = Record<string, unknown>

type Translate = (key: string, english: string, params?: Params, plural?: number) => string
let translate: Translate = (_key, english) => english

/** `plural`: the count that picks the form, when the message has several. */
export function tr(key: string, english: string, params?: Params, plural?: number): string {
  return translate(key, english, params, plural)
}

export function setTranslator(fn: Translate) {
  translate = fn
}
