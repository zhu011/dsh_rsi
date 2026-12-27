import type { Context } from '@deepseek-ai/cordis'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { CustomAssetSpec } from '../config'
import { SKILL_NAME_RE, type AssetFile } from '../surface'
import { commonGuard } from './common'
import type { KindAdapter } from './types'

interface SystemPromptRuntime {
  section(s: { name: string; order: number; text: string }): () => void
}

/**
 * File adapter — config-declared evolution targets backed by ONE live file
 * outside the plugin's own state (AGENTS.md, a long-term memory file, …).
 *
 * The asset's identity is the configured id (the model cannot rename it);
 * proposals may only edit the single configured rel. Absorption writes the
 * live file (and, for runtime 'systemPrompt', hot-mounts it as a prompt
 * section); rollback restores or removes exactly that one file.
 */
export class FileAdapter implements KindAdapter {
  readonly kind: string
  readonly probeStyle: 'behavioral' | 'agentLoop'
  readonly label: string
  readonly rel: string
  readonly liveFile: string
  readonly runtime: 'file' | 'systemPrompt'

  constructor(
    private readonly ctx: Context,
    spec: CustomAssetSpec,
    private readonly managedDir: string,
  ) {
    if (!SKILL_NAME_RE.test(spec.id)) {
      throw new Error(`customAssets id ${JSON.stringify(spec.id)} must match /^[a-z0-9]+(?:-[a-z0-9]+)*$/`)
    }
    if (!spec.file || spec.file.includes('..') || spec.file.startsWith('/') || spec.file.includes('\\')) {
      throw new Error(`customAssets[${spec.id}].file must be a safe relative path, got ${JSON.stringify(spec.file)}`)
    }
    if (!spec.liveFile) {
      throw new Error(`customAssets[${spec.id}].liveFile is required`)
    }
    this.kind = spec.id
    this.label = spec.label || spec.id
    this.rel = spec.file
    this.liveFile = expandHome(spec.liveFile)
    this.runtime = spec.runtime
    this.probeStyle = spec.probe
  }

  primaryRel(): string {
    return this.rel
  }

  async discoverNames(): Promise<string[]> {
    return [this.kind]
  }

  async readAsset(name: string): Promise<{ files: AssetFile[] } | null> {
    if (name !== this.kind) return null
    try {
      return { files: [{ rel: this.rel, content: await readFile(this.liveFile, 'utf8') }] }
    } catch {
      // fall back to the managed copy (a versioned but not-yet-live state)
      try {
        return { files: [{ rel: this.rel, content: await readFile(join(this.managedDir, this.rel), 'utf8') }] }
      } catch {
        return null
      }
    }
  }

  validate(name: string, edits: Record<string, string>, probeTexts: string[]): string | null {
    if (name !== this.kind) return `unknown asset name ${JSON.stringify(name)} for kind ${this.kind}`
    const guard = commonGuard(edits, [this.rel], probeTexts)
    if (guard) return guard
    const content = edits[this.rel]!
    if (content.trim().length < 20) return 'content is too short to be a usable asset'
    return null
  }

  async absorb(
    _name: string,
    tree: Record<string, string>,
    _version: number,
    track: (disposer: () => void | Promise<void>) => void,
  ): Promise<string[]> {
    const content = tree[this.rel] ?? ''
    if (!content) throw new Error(`absorb: ${this.rel} missing from proposal`)
    await this.writeLive(content)
    const notes = [`file:${this.liveFile}`]
    if (this.runtime === 'systemPrompt') {
      const systemPrompt = this.ctx.get('systemPrompt') as SystemPromptRuntime | undefined
      if (!systemPrompt) throw new Error('systemPrompt service unavailable; cannot hot-mount the file asset')
      track(systemPrompt.section({ name: `self-evolve:file:${this.kind}`, order: 300, text: content.trim() }))
      notes.push('systemPrompt.section')
    }
    return notes
  }

  async restoreFiles(_name: string, tree: Record<string, string>): Promise<void> {
    await this.writeLive(tree[this.rel] ?? '')
  }

  async removeFiles(): Promise<void> {
    await rm(this.liveFile, { force: true })
    await rm(join(this.managedDir, this.rel), { force: true })
  }

  contentOf(_name: string, tree: Record<string, string>): string {
    return tree[this.rel] ?? ''
  }

  managedRoot(): string {
    return this.managedDir
  }

  /** Candidate mounting for agent-loop probes: live-write + undo. */
  async mountCandidate(_name: string, tree: Record<string, string>): Promise<() => Promise<void>> {
    const content = tree[this.rel] ?? ''
    const original = await readFile(this.liveFile, 'utf8').catch(() => null)
    await this.writeLive(content)
    return async () => {
      if (original === null) await rm(this.liveFile, { force: true })
      else await this.writeLive(original)
    }
  }

  private async writeLive(content: string): Promise<void> {
    await mkdir(dirname(this.liveFile), { recursive: true })
    await writeFile(this.liveFile, content, 'utf8')
  }
}

function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) {
    return join(homedir(), path.slice(2))
  }
  return path
}
