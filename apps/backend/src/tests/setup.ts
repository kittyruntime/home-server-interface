import { rmSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Imported first by every test file. auth.ts and containerStacks.ts read these
// when they load, so the tests import the backend's modules dynamically.
process.env.JWT_SECRET = 'backend-tests-only-secret-at-least-32-characters'

export const stacksTestDir = await mkdtemp(join(tmpdir(), 'hsi-stacks-test-'))
process.env.HSI_CONTAINERS_DIR = stacksTestDir
process.on('exit', () => rmSync(stacksTestDir, { recursive: true, force: true }))
