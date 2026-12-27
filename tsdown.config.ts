import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// The client build preset lives in the DSH checkout (found from DSH_REPO,
// else a sibling ../deepseek-harness). This repository is standalone: the
// preset is consumed read-only, exactly as DSH ships it.
const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(process.env.DSH_REPO || resolve(here, '../deepseek-harness'))

const { clientBundle } = await import(pathToFileURL(resolve(repo, 'packages/client/tsdown.client.ts')).href)

// Single preset builds both halves:
//  - Node half from src/index.ts (externalizes @deepseek-ai/*)
//  - Browser half from src/client/index.ts (closure-factory bundle,
//    window.__ModuleLoader__.load, baseline externals)
export default clientBundle(import.meta.dirname, ['src/index.ts'])
