import type { Context } from '@deepseek-ai/cordis'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Config } from '../config'
import {
  EVOLVED_PROMPT_ASSETS,
  isLoopPrompt,
  promptFileBase,
  promptNameOfFile,
  type AssetFile,
} from '../surface'
import { DEFAULT_COMPOSE_PROMPT } from '../compose'
import { DEFAULT_PROPOSE_PROMPT } from '../propose'
import { DEFAULT_REFLECT_PROMPT } from '../reflect'
import { DEFAULT_JUDGE_PROMPT } from '../select'
import { commonGuard } from './common'
import type { KindAdapter } from './types'

interface SystemPromptRuntime {
  section(s: { name: string; order: number; text: string }): () => void
}

const LOOP_PROMPT_DEFAULTS: Record<string, string> = {
  // note: keyed by canonical loop-prompt names; read via string index

  'evolve:propose': DEFAULT_PROPOSE_PROMPT,
  'evolve:judge': DEFAULT_JUDGE_PROMPT,
  'evolve:compose': DEFAULT_COMPOSE_PROMPT,
  'evolve:reflect': DEFAULT_REFLECT_PROMPT,
}

export class PromptAdapter implements KindAdapter {
  readonly kind = 'prompt'
  readonly probeStyle = 'behavioral' as const

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {}

  primaryRel(name: string): string {
    return `${promptFileBase(name)}.md`
  }

  async discoverNames(root: string): Promise<string[]> {
    const names: string[] = [...EVOLVED_PROMPT_ASSETS]
    try {
      for (const entry of await readdir(root)) {
        if (entry.endsWith('.md') && !entry.startsWith('INDEX')) {
          names.push(promptNameOfFile(entry.slice(0, -3)))
        }
      }
    } catch {}
    return [...new Set(names)]
  }

  async readAsset(name: string, root: string): Promise<{ files: AssetFile[] } | null> {
    try {
      const content = await readFile(join(root, this.primaryRel(name)), 'utf8')
      return { files: [{ rel: this.primaryRel(name), content }] }
    } catch {
      // loop prompts exist as code defaults until an epoch adopts a version
      if (isLoopPrompt(name)) {
        const text = LOOP_PROMPT_DEFAULTS[name] ?? ''
        return text ? { files: [{ rel: this.primaryRel(name), content: text }] } : null
      }
      return null
    }
  }

  validate(name: string, edits: Record<string, string>, probeTexts: string[]): string | null {
    const guard = commonGuard(edits, [this.primaryRel(name)], probeTexts)
    if (guard) return guard
    const content = edits[this.primaryRel(name)]!
    if (content.trim().length < 20) return 'prompt content is too short to be a prompt'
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
    const systemPrompt = this.ctx.get('systemPrompt') as SystemPromptRuntime | undefined
    if (!systemPrompt) throw new Error('systemPrompt service unavailable; cannot absorb a prompt asset')
    track(systemPrompt.section({ name: `self-evolve:${name}`, order: 300, text: content.trim() }))
    return ['systemPrompt.section']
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
    await rm(join(this.managedRoot(this.config), this.primaryRel(name)), { force: true })
  }

  contentOf(name: string, tree: Record<string, string>): string {
    return tree[this.primaryRel(name)] ?? ''
  }

  managedRoot(config: { managedDir: string }): string {
    return config.managedDir
  }
}
