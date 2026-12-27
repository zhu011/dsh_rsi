import type { Context } from '@deepseek-ai/cordis'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Config } from '../config'
import { validateAgentJson, type AgentAsset, type AssetFile } from '../surface'
import { commonGuard } from './common'
import type { KindAdapter } from './types'

interface PresetsRuntime {
  register(d: {
    id: string
    name: string
    description: string
    order: number
    plugins: unknown[]
  }): Promise<() => Promise<void>>
}

/**
 * Agent (mode) adapter. The evolvable surface is the preset definition:
 * persona + tool preference + optional full declarative rows (plugins),
 * every row allowlisted by config.presetRowAllowlist — a mode can evolve
 * its composition, never its code.
 */
export class AgentAdapter implements KindAdapter {
  readonly kind = 'agent'
  readonly probeStyle = 'agentLoop' as const

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {}

  primaryRel(name: string): string {
    return `${name}/agent.json`
  }

  async discoverNames(root: string): Promise<string[]> {
    const out: string[] = []
    try {
      for (const entry of await readdir(root)) {
        if (entry === 'versions' || entry === 'skills' || entry === 'probe-work') continue
        try {
          const asset = await this.readAsset(entry, root)
          if (asset) out.push(entry)
        } catch {}
      }
    } catch {}
    return out
  }

  async readAsset(name: string, root: string): Promise<{ files: AssetFile[] } | null> {
    try {
      return {
        files: [{ rel: `${name}/agent.json`, content: await readFile(join(root, name, 'agent.json'), 'utf8') }],
      }
    } catch {
      return null
    }
  }

  validate(name: string, edits: Record<string, string>, probeTexts: string[]): string | null {
    const guard = commonGuard(edits, [`${name}/agent.json`], probeTexts)
    if (guard) return guard
    const err = validateAgentJson(edits[`${name}/agent.json`]!, name, this.config.presetRowAllowlist)
    if (err) return err
    if (Object.keys(edits).length > 1) return 'an agent asset is a single agent.json file'
    return null
  }

  async absorb(
    name: string,
    tree: Record<string, string>,
    _version: number,
    track: (disposer: () => void | Promise<void>) => void,
  ): Promise<string[]> {
    const raw = tree[`${name}/agent.json`] ?? ''
    if (!raw) throw new Error(`absorb: ${name}/agent.json missing from proposal`)
    const asset = JSON.parse(raw) as AgentAsset
    const presets = this.ctx.get('agentPresets') as PresetsRuntime | undefined
    if (!presets) throw new Error('agentPresets service unavailable; cannot absorb an agent asset')
    const toolsNote = asset.tools.length
      ? ` Tool preference: ${asset.tools.join(', ')} (availability depends on the mounting preset).`
      : ''
    const plugins = asset.plugins?.length
      ? asset.plugins.map((row) => ({ ...row }))
      : [
          {
            id: 'persona',
            name: '@deepseek-ai/dsh-persona',
            config: { prefix: asset.persona, complete: true, includeRuntimeContext: false },
          },
        ]
    const unregister = await presets.register({
      id: asset.id,
      name: asset.name,
      description: `${asset.description}${toolsNote} [evolved by dsh-self-evolve]`,
      order: 900,
      plugins,
    })
    track(() => void unregister())
    return ['agentPresets.register']
  }

  async restoreFiles(name: string, tree: Record<string, string>): Promise<void> {
    const root = this.managedRoot(this.config)
    await mkdir(join(root, name), { recursive: true })
    for (const [rel, content] of Object.entries(tree)) {
      await writeFile(join(root, rel), content, 'utf8')
    }
  }

  async removeFiles(name: string): Promise<void> {
    await rm(join(this.managedRoot(this.config), name), { recursive: true, force: true })
  }

  contentOf(name: string, tree: Record<string, string>): string {
    return tree[`${name}/agent.json`] ?? ''
  }

  async mountAgentPreset(
    name: string,
    tree: Record<string, string>,
  ): Promise<{ presetId: string; undo: () => Promise<void> } | null> {
    const raw = tree[`${name}/agent.json`] ?? ''
    if (!raw) return null
    const asset = JSON.parse(raw) as AgentAsset
    const presets = this.ctx.get('agentPresets') as PresetsRuntime | undefined
    if (!presets) return null
    const presetId = `${asset.id}-probe-${Math.random().toString(36).slice(2, 8)}`
    const plugins = asset.plugins?.length
      ? asset.plugins.map((row) => ({ ...row }))
      : [
          {
            id: 'persona',
            name: '@deepseek-ai/dsh-persona',
            config: { prefix: asset.persona, complete: true, includeRuntimeContext: false },
          },
        ]
    const unregister = await presets.register({
      id: presetId,
      name: `${asset.name} (probe)`,
      description: 'probe candidate preset',
      order: 900,
      plugins,
    })
    return { presetId, undo: async () => { await unregister() } }
  }

  managedRoot(config: { managedDir: string }): string {
    return config.managedDir
  }
}
