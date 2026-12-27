// Link the dsh packages this plugin needs into its own node_modules.
//
// The plugin is a STANDALONE bundle directory inside the monorepo — it is
// deliberately NOT a pnpm workspace member, so its node_modules is never
// resolved by pnpm. Instead this script creates directory junctions (no
// admin rights needed on Windows, and plain symlinks on POSIX) pointing at
// the repo sources. Node's ancestor resolution then finds every import, and
// the transitive deps of each linked package resolve from that package's own
// node_modules (already installed by the monorepo).
//
// Usage: node scripts/link-deps.mjs
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
// DSH checkout owning the sources (DSH_REPO env, else a sibling checkout)
const repoRoot = resolve(process.env.DSH_REPO || resolve(pluginRoot, '../deepseek-harness'))

const LINKS = {
  '@deepseek-ai/cordis': 'vendor/cordis',
  '@deepseek-ai/schemastery': 'vendor/schemastery',
  '@deepseek-ai/dsh-tools': 'packages/core/tools',
  '@deepseek-ai/dsh-llm': 'packages/llm/llm',
  '@types/node': 'node_modules/@types/node',
  '@types/react': 'node_modules/@types/react',
  '@types/react-dom': 'node_modules/@types/react-dom',
  '@types/js-yaml': 'node_modules/@types/js-yaml',
  'js-yaml': 'node_modules/js-yaml',
}

for (const [pkg, rel] of Object.entries(LINKS)) {
  const link = join(pluginRoot, 'node_modules', ...pkg.split('/'))
  const target = resolve(repoRoot, rel)
  if (!existsSync(target)) {
    console.error(`FAIL: link target missing: ${target}`)
    process.exitCode = 1
    continue
  }
  mkdirSync(dirname(link), { recursive: true })
  rmSync(link, { recursive: true, force: true })
  try {
    symlinkSync(target, link, 'junction')
  } catch {
    symlinkSync(target, link, 'dir')
  }
  console.log(`linked ${pkg} -> ${target}`)
}
console.log('done')
