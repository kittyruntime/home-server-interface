import { readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants, gzip } from 'node:zlib'
import { defineConfig, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath, URL } from 'node:url'

// Writes a .br and a .gz next to each text file of the build. The backend
// serves them as they are, so the NAS never spends CPU on compression.
// Browsers only accept Brotli over HTTPS: gzip covers a plain HTTP address.
function precompress(): Plugin {
  let outDir = ''
  return {
    name: 'hsi:precompress',
    apply: 'build',
    configResolved(config) { outDir = path.resolve(config.root, config.build.outDir) },
    async closeBundle() {
      const files = await readdir(outDir, { recursive: true })
      await Promise.all(files.filter(f => /\.(js|css|html|svg|webmanifest)$/.test(f)).map(async f => {
        const file = path.join(outDir, f)
        const source = await readFile(file)
        const [br, gz] = await Promise.all([
          promisify(brotliCompress)(source, { params: { [constants.BROTLI_PARAM_SIZE_HINT]: source.length } }),
          promisify(gzip)(source, { level: 9 }),
        ])
        // Not worth a variant the browser gains nothing from.
        if (br.length < source.length) await writeFile(`${file}.br`, br)
        if (gz.length < source.length) await writeFile(`${file}.gz`, gz)
      }))
    },
  }
}

// The page finds its code in steps: the entry, then the language, then the
// dashboard, then its widgets, each a round trip. The build knows them all, so
// a script in index.html asks for them at once. It only names files: what to
// show is still decided by the router and i18n.
function preloadBoot(): Plugin {
  return {
    name: 'hsi:preload-boot',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        const chunks = Object.values(ctx.bundle ?? {}).filter(o => o.type === 'chunk')
        const byFile = new Map(chunks.map(c => [c.fileName, c]))
        const files = (module: string): string[] => {
          const root = chunks.find(c => c.moduleIds.some(id => id.endsWith(module)))
          if (!root) throw new Error(`${module} is in no chunk: update preloadBoot`)
          const seen = new Set([root.fileName])
          for (const file of seen) for (const dep of byFile.get(file)?.imports ?? []) seen.add(dep)
          return [...seen].filter(file => !html.includes(`/${file}"`))
        }
        const locales = { en: files('/src/i18n/locales/en.ts'), fr: files('/src/i18n/locales/fr.ts') }
        const dashboard = [...new Set([...files('/src/views/DashboardLayout.vue'), ...files('/src/components/widgets/types/index.ts')])]
        // Same choice of language as initialLocale() in src/i18n/index.ts.
        const script = `(function(){try{
var l=${JSON.stringify(locales)},s=localStorage.getItem('locale'),n=(navigator.languages||[navigator.language]).map(function(x){return x.slice(0,2).toLowerCase()})
var f=l[l[s]?s:n.find(function(x){return l[x]})||'en']
if(location.pathname==='/'&&localStorage.getItem('token'))f=f.concat(${JSON.stringify(dashboard)})
f.forEach(function(h){var e=document.createElement('link');e.rel='modulepreload';e.crossOrigin='';e.href='/'+h;document.head.appendChild(e)})
}catch(e){}})()`
        // Ahead of the stylesheet, which would hold an inline script back.
        const entry = html.indexOf('<script type="module"')
        return `${html.slice(0, entry)}<script>${script}</script>\n    ${html.slice(entry)}`
      },
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [vue(), tailwindcss(), preloadBoot(), precompress()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  build: {
    // Fonts stay files: a script the page never shows is then never fetched,
    // where an inlined one weighs on everyone's stylesheet.
    assetsInlineLimit: file => (file.endsWith('.woff2') || file.endsWith('.woff') ? false : undefined),
    rolldownOptions: {
      output: {
        // Shared packs are named after every screen that uses them otherwise.
        chunkFileNames: chunk => (chunk.name.startsWith('shared') ? 'assets/shared-[hash].js' : 'assets/[name]-[hash].js'),
        // Packs can import each other: without this, one may run before the
        // code it needs (Vue itself) is ready, and the page stays blank.
        strictExecutionOrder: true,
        codeSplitting: {
          groups: [{
            // Modules several screens share, mostly icons and small UI parts,
            // would each get their own file, and opening the dashboard would
            // take over a hundred requests. They are packed by the screens
            // that use them, small packs joining the closest one.
            name: 'shared',
            minShareCount: 2,
            entriesAware: true,
            entriesAwareMergeThreshold: 20 * 1024,
          }],
        },
      },
    },
  },
  server: {
    proxy: {
      '/trpc': 'http://localhost:9001',
      '/health': 'http://localhost:9001',
      '/ca.crt': 'http://localhost:9001',
      '/files': 'http://localhost:9001',
      // Trailing slash matters: Vite's proxy matches by plain string prefix
      // (url.startsWith(key)), so a bare '/s' would also swallow '/src/*'
      // (and anything else starting with "/s"), breaking every dev module
      // request. '/s/' only matches the actual /s/:token share routes.
      '/s/': 'http://localhost:9001',
      '/containers': 'http://localhost:9001',
      '/system': 'http://localhost:9001',
      '/assistant': 'http://localhost:9001',
      '/vm-console': { target: 'ws://localhost:9001', ws: true },
    },
  },
})
