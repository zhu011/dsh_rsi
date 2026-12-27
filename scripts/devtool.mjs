// Cross-platform dev-tool runner: resolves the DSH checkout that owns the
// build toolchain (tsdown/tsc/tsx) and spawns the requested tool from it.
//
//   node scripts/devtool.mjs tsc        -> typecheck
//   node scripts/devtool.mjs test       -> unit tests
//   node scripts/devtool.mjs build      -> tsdown build (lib/)
//
// The DSH checkout is found from `DSH_REPO` (absolute path), else a sibling
// `../deepseek-harness`. This repository is standalone: it never contains
// node_modules and never runs pnpm install.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(process.env.DSH_REPO || resolve(here, '../../deepseek-harness'))
const tools = resolve(repo, 'node_modules')
const bin = resolve(tools, '.bin')

const jobs = {
  tsc: ['node', [resolve(tools, 'typescript/lib/tsc.js'), '--noEmit', '-p', 'tsconfig.json']],
  test: ['node', ['--import', pathToFileURL(resolve(tools, 'tsx/dist/loader.mjs')).href, 'test/unit.test.ts']],
  build: ['node', [resolve(tools, 'tsdown/dist/run.mjs')]],
}

const job = jobs[process.argv[2] ?? '']
if (!job) {
  console.error('usage: node scripts/devtool.mjs <tsc|test|build>')
  process.exit(2)
}
if (!existsSync(tools)) {
  console.error(`DSH checkout not found at ${repo} — set DSH_REPO to a deepseek-harness source clone with node_modules installed`)
  process.exit(2)
}
const result = spawnSync(job[0], job[1], { stdio: 'inherit', shell: false, cwd: resolve(here, '..') })
process.exit(result.status ?? 1)
