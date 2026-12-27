import type { Context } from '@deepseek-ai/cordis'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Config } from '../config'
import { parseSkillParts, validateSkillMarkdown, type AssetFile } from '../surface'
import { commonGuard } from './common'
import type { KindAdapter } from './types'

interface SkillsRuntime {
  register(s: {
    name: string
    description: string
    content: string
    source: string
    invocation: { modelInvocable: boolean; userInvocable: boolean }
  }): () => void
}

export class SkillAdapter implements KindAdapter {
  readonly kind = 'skill'
  readonly probeStyle = 'agentLoop' as const

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {}

  primaryRel(name: string): string {
    return `${name}/SKILL.md`
  }

  async discoverNames(root: string): Promise<string[]> {
    const out: string[] = []
    try {
      for (const entry of await readdir(root)) {
        try {
          const asset = await this.readAsset(entry, root)
          if (asset) out.push(entry)
        } catch {}
      }
    } catch {}
    return out
  }

  async readAsset(name: string, root: string): Promise<{ files: AssetFile[] } | null> {
    const files: AssetFile[] = []
    try {
      files.push({ rel: `${name}/SKILL.md`, content: await readFile(join(root, name, 'SKILL.md'), 'utf8') })
    } catch {
      return null
    }
    try {
      for (const entry of await readdir(join(root, name))) {
        if (entry === 'SKILL.md') continue
        const abs = join(root, name, entry)
        try {
          if ((await stat(abs)).isFile()) files.push({ rel: `${name}/${entry}`, content: await readFile(abs, 'utf8') })
        } catch {}
      }
    } catch {}
    return files.length ? { files } : null
  }

  validate(name: string, edits: Record<string, string>, probeTexts: string[]): string | null {
    const guard = commonGuard(edits, [`${name}/SKILL.md`], probeTexts)
    if (guard) return guard
    const err = validateSkillMarkdown(edits[`${name}/SKILL.md`]!, name)
    if (err) return err
    const extra = Object.keys(edits).filter((r) => r !== `${name}/SKILL.md` && !r.startsWith(`${name}/`))
    if (extra.length) return `files outside the skill directory: ${extra.join(', ')}`
    return null
  }

  async absorb(
    name: string,
    tree: Record<string, string>,
    _version: number,
    track: (disposer: () => void | Promise<void>) => void,
  ): Promise<string[]> {
    const content = tree[`${name}/SKILL.md`] ?? ''
    if (!content) throw new Error(`absorb: ${name}/SKILL.md missing from proposal`)
    const parsed = parseSkillParts(content)
    const description = parsed?.description || name
    const body = parsed?.body ?? content.trim()

    const root = await this.liveRoot()
    const target = join(root, name)
    await mkdir(target, { recursive: true })
    for (const [rel, text] of Object.entries(tree)) {
      if (rel === `${name}/SKILL.md`) {
        await writeFile(join(root, rel), text, 'utf8')
      } else {
        const sub = join(target, rel.slice(name.length + 1))
        await mkdir(join(sub, '..'), { recursive: true })
        await writeFile(sub, text, 'utf8')
      }
    }

    const skills = this.ctx.get('skills') as SkillsRuntime | undefined
    const disposer = skills?.register({
      name,
      description,
      content: body,
      source: 'runtime',
      invocation: { modelInvocable: true, userInvocable: true },
    })
    if (disposer) track(disposer)
    return ['files', ...(disposer ? ['skills.register'] : [])]
  }

  async restoreFiles(name: string, tree: Record<string, string>): Promise<void> {
    const root = await this.liveRoot()
    for (const [rel, content] of Object.entries(tree)) {
      const target = join(root, rel)
      await mkdir(join(target, '..'), { recursive: true })
      await writeFile(target, content, 'utf8')
    }
    void name
  }

  async removeFiles(name: string): Promise<void> {
    await rm(join(await this.liveRoot(), name), { recursive: true, force: true })
  }

  contentOf(name: string, tree: Record<string, string>): string {
    return tree[`${name}/SKILL.md`] ?? ''
  }

  managedRoot(config: { managedDir: string }): string {
    return config.managedDir
  }

  async liveRoot(): Promise<string> {
    const managed = this.config.managedDir
    const dir = this.config.skillDirs[0] || join(managed, 'skills')
    await mkdir(dir, { recursive: true })
    return dir
  }

  async mountCandidate(name: string, tree: Record<string, string>): Promise<() => void | Promise<void>> {
    const skills = this.ctx.get('skills') as SkillsRuntime | undefined
    const content = tree[`${name}/SKILL.md`] ?? ''
    const parsed = parseSkillParts(content)
    const disposer = skills?.register({
      name,
      description: parsed?.description ?? name,
      content: parsed?.body ?? content,
      source: 'runtime',
      invocation: { modelInvocable: true, userInvocable: true },
    })
    return disposer ?? (() => {})
  }
}
