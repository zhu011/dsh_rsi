import type { Context } from '@deepseek-ai/cordis'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { Config, PresetFileSpec } from '../config'
import { SKILL_NAME_RE, validatePresetCordisYml, type AssetFile } from '../surface'
import { load as loadYaml } from 'js-yaml'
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
 * PresetFileAdapter — evolves user-root agent preset FILES (the rc.6
 * `$DSH_HOME/.agent-presets/<id>/agent.cordis.yml` roster: "where a person —
 * or an agent — authors their own").
 *
 * One adapter instance serves the kind `preset-file`; each configured
 * `presetFiles` entry is one asset NAME (the preset id). Validation enforces
 * the mount rules dsh-agent-presets itself enforces: persona as the only
 * top-level row, every service row inside a group with an isolate realm, and
 * every package name inside presetRowAllowlist — a preset file can evolve its
 * composition, never its code. Absorption writes the file AND hot-registers
 * the preset so sessions see it immediately.
 */
export class PresetFileAdapter implements KindAdapter {
  readonly kind = 'preset-file'
  readonly probeStyle = 'agentLoop' as const
  private readonly specs = new Map<string, PresetFileSpec>()

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
    private readonly managedDir: string,
  ) {
    for (const spec of config.presetFiles) {
      if (!SKILL_NAME_RE.test(spec.id)) {
        throw new Error(`presetFiles id ${JSON.stringify(spec.id)} must match /^[a-z0-9]+(?:-[a-z0-9]+)*$/`)
      }
      this.specs.set(spec.id, spec)
    }
  }

  primaryRel(name: string): string {
    return `${name}/agent.cordis.yml`
  }

  async discoverNames(): Promise<string[]> {
    return [...this.specs.keys()].sort()
  }

  async readAsset(name: string): Promise<{ files: AssetFile[] } | null> {
    if (!this.specs.has(name)) return null
    const candidates = [this.liveFile(name), join(this.managedDir, this.primaryRel(name))]
    for (const target of candidates) {
      try {
        return { files: [{ rel: this.primaryRel(name), content: await readFile(target, 'utf8') }] }
      } catch {}
    }
    return null
  }

  validate(name: string, edits: Record<string, string>, probeTexts: string[]): string | null {
    if (!this.specs.has(name)) return `unknown preset asset ${JSON.stringify(name)} for kind preset-file`
    const guard = commonGuard(edits, [this.primaryRel(name)], probeTexts)
    if (guard) return guard
    const content = edits[this.primaryRel(name)]!
    const problem = validatePresetCordisYml(content, this.config.presetRowAllowlist)
    if (problem) return problem
    return null
  }

  async absorb(
    name: string,
    tree: Record<string, string>,
    _version: number,
    track: (disposer: () => void | Promise<void>) => void,
  ): Promise<string[]> {
    const content = tree[this.primaryRel(name)] ?? ''
    if (!content) throw new Error(`absorb: ${this.primaryRel(name)} missing from proposal`)
    const rows = loadYaml(content) as unknown[]
    const spec = this.specs.get(name)!
    await mkdir(dirname(this.liveFile(name)), { recursive: true })
    await writeFile(this.liveFile(name), content, 'utf8')
    const notes = [`file:${this.liveFile(name)}`]
    const presets = this.ctx.get('agentPresets') as PresetsRuntime | undefined
    if (presets) {
      try {
        const unregister = await presets.register({
          id: name,
          name: spec.label || name,
          description: `Evolved agent preset (${name}) [dsh-self-evolve]`,
          order: 900,
          plugins: rows,
        })
        track(() => void unregister())
        notes.push('agentPresets.register')
      } catch (exc) {
        notes.push(`hot-register skipped: ${(exc as Error).message.slice(0, 120)}`)
      }
    }
    return notes
  }

  async restoreFiles(name: string, tree: Record<string, string>): Promise<void> {
    const content = tree[this.primaryRel(name)] ?? ''
    await mkdir(dirname(this.liveFile(name)), { recursive: true })
    await writeFile(this.liveFile(name), content, 'utf8')
  }

  async removeFiles(name: string): Promise<void> {
    await rm(this.liveFile(name), { force: true })
    await rm(join(this.managedDir, this.primaryRel(name)), { force: true })
  }

  contentOf(name: string, tree: Record<string, string>): string {
    return tree[this.primaryRel(name)] ?? ''
  }

  managedRoot(): string {
    return this.managedDir
  }

  /** Candidate mounting for agent-loop probes: temp preset registration. */
  async mountAgentPreset(
    name: string,
    tree: Record<string, string>,
  ): Promise<{ presetId: string; undo: () => Promise<void> } | null> {
    const content = tree[this.primaryRel(name)] ?? ''
    if (!content) return null
    const presets = this.ctx.get('agentPresets') as PresetsRuntime | undefined
    if (!presets) return null
    let rows: unknown[]
    try {
      rows = loadYaml(content) as unknown[]
    } catch {
      return null
    }
    const presetId = `${name}-probe-${Math.random().toString(36).slice(2, 8)}`
    const unregister = await presets.register({
      id: presetId,
      name: `${name} (probe)`,
      description: 'probe candidate preset',
      order: 900,
      plugins: rows,
    })
    return { presetId, undo: async () => { await unregister() } }
  }

  private liveFile(name: string): string {
    const root = process.env.DSH_HOME ? join(process.env.DSH_HOME, '.agent-presets') : join(homedir(), '.dsh', '.agent-presets')
    return join(root, name, 'agent.cordis.yml')
  }
}
