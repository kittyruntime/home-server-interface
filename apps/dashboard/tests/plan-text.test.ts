import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import en from '../src/i18n/locales/en/planText.ts'
import fr from '../src/i18n/locales/fr/planText.ts'
import { planText, planTextKey } from '../src/lib/plan-text.ts'
import { setTranslator } from '../src/lib/tr.ts'

const SAMPLE: Record<string, string> = {
  path: '/srv/my data', disks: '/dev/sda, /dev/sdb', images: 'a:1, b:2', services: 'web, db', n: '12', start: '0', end: '50', text: 'some words, here', name: 'My photos', names: 'one, two',
}
const fill = (text: string) => text.replace(/\{(\w+)\}/g, (_, k: string) => SAMPLE[k] ?? `the-${k}`)

test('each step text is told from the others, and keeps its values', () => {
  setTranslator((key, english, params) => {
    const text = (fr as Record<string, string>)[key.replace('planText.', '')]
    return text ? text.replace(/\{(\w+)\}/g, (_, k: string) => String(params?.[k])) : english
  })
  try {
    for (const [key, template] of Object.entries(en)) {
      assert.equal(planTextKey(fill(template)), key, template)
      assert.equal(planText(fill(template)), fill((fr as Record<string, string>)[key]!))
    }
    assert.equal(planText('Something a newer server says about sda'), 'Something a newer server says about sda')
  } finally { setTranslator((_key, english) => english) }
})

// A server text that changes would silently show in English again.
test('the step texts are still those of the server', () => {
  const root = new URL('../../', import.meta.url)
  const read = (dir: string, ext: string) => readdirSync(new URL(dir, root)).filter(f => f.endsWith(ext) && !/_test\.go$/.test(f)).map(f => readFileSync(new URL(dir + f, root), 'utf8'))
  const source = [...read('root-worker/', '.go'), ...read('backend/src/services/', '.ts')].join('\n').replaceAll('\\"', '"')
  // Some are put together from two texts: "... at every boot" + ", on first access".
  const said = (part: string) => source.includes(part) || [...part].some((_, i) => i > 1 && i < part.length - 1 && source.includes(part.slice(0, i)) && source.includes(part.slice(i)))
  // And a few from more pieces than that.
  const pieced = /^Create the zvol|\. Warning: The certificate|using all free space|^\{group\} keeps|\(its services/
  const gone = Object.values(en).filter(t => !pieced.test(t)).flatMap(t => t.split(/\{\w+\}/).filter(part => part.trim().length > 3 && !said(part)).map(part => `${part} (${t})`))
  assert.deepEqual(gone, [])
})
