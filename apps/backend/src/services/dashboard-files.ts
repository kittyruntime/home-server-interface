import path from 'node:path'
import fastifyStatic from '@fastify/static'
import type { FastifyInstance } from 'fastify'

/** Serves the built dashboard, a single-page app, from `dir`. */
export function serveDashboard(app: FastifyInstance, dir: string) {
  const assets = path.join(dir, 'assets') + path.sep

  // wildcard: true (default) registers GET /* which serves existing files and
  // calls reply.callNotFound() for missing ones, triggering the handler below.
  app.register(fastifyStatic, {
    root: dir,
    // The build leaves a .br and a .gz next to each text file, sent as they
    // are: the NAS spends no CPU on compression.
    preCompressed: true,
    // Files under assets/ carry a hash of their content in their name, so a
    // browser can keep them for good. The rest, index.html first, is checked
    // on every visit: it names the files of the installed version.
    setHeaders(reply, file) {
      void reply.header('cache-control', file.startsWith(assets) ? 'public, max-age=31536000, immutable' : 'no-cache')
    },
  })

  // Unknown routes get index.html (client-side routing). A missing asset (a
  // page still open across an update) is an error, not a page.
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/assets/')) return reply.status(404).send({ message: 'Not found' })
    return reply.sendFile('index.html')
  })
}
