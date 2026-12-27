import type { Context } from '@deepseek-ai/cordis'
import { readdir, rm, writeFile } from 'node:fs/promises'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Config } from '../config'
import { readFile } from 'node:fs/promises'
import { validateToolJson, type AssetFile } from '../surface'
import { toolDefinitionFromRaw, type ToolsRuntimeShape } from '../tool-factory'
import { commonGuard } from './common'
import type { KindAdapter } from './types'

export class ToolAdapter implements KindAdapter {
  readonly kind = 'tool'
  readonly probeStyle = 'replay' as const

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {}

  primaryRel(name: string): string {
    return `${name}.json`
  }

  async discoverNames(root: string): Promise<string[]> {
    try {
      return (await readdir(root))
        .filter((entry) => entry.endsWith('.json') && !entry.startsWith('INDEX'))
        .map((entry) => entry.slice(0, -5))
    } catch {
      return []
    }
  }

  async readAsset(name: string, root: string): Promise<{ files: AssetFile[] } | null> {
    try {
      return { files: [{ rel: `${name}.json`, content: await readFile(join(root, `${name}.json`), 'utf8') }] }
    } catch {
      return null
    }
  }

  validate(name: string, edits: Record<string, string>, probeTexts: string[]): string | null {
    const guard = commonGuard(edits, [`${name}.json`], probeTexts)
    if (guard) return guard
    const err = validateToolJson(edits[`${name}.json`]!, name)
    if (err) return err
    if (Object.keys(edits).length > 1) return 'a tool asset is a single tool.json file'
    return null
  }

  async absorb(
    name: string,
    tree: Record<string, string>,
    _version: number,
    track: (disposer: () => void | Promise<void>) => void,
  ): Promise<string[]> {
    const raw = tree[`${name}.json`] ?? ''
    if (!raw) throw new Error(`absorb: ${name}.json missing from proposal`)
    const tools = this.ctx.get('tools') as ToolsRuntimeShape | undefined
    if (!tools) throw new Error('tools service unavailable; cannot absorb a tool asset')
    track(tools.register(toolDefinitionFromRaw(raw, tools)))
    return ['tools.register']
  }

  async restoreFiles(name: string, tree: Record<string, string>): Promise<void> {
    const root = this.managedRoot(this.config)
    await mkdir(root, { recursive: true })
    for (const [rel, content] of Object.entries(tree)) {
      await writeFile(join(root, rel), content, 'utf8')
    }
    void name
  }

  async removeFiles(name: string): Promise<void> {
    await rm(join(this.managedRoot(this.config), `${name}.json`), { force: true })
  }

  contentOf(name: string, tree: Record<string, string>): string {
    return tree[`${name}.json`] ?? ''
  }

  managedRoot(config: { managedDir: string }): string {
    return config.managedDir
  }
}
