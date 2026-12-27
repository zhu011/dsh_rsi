import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

/**
 * Plugin state on disk — receipts, versions, snapshots, experience library.
 *
 * Layout under `stateDir` (default `<dsh home>/self-evolve`):
 *
 *   receipts/<epochId>.json       one receipt per probe / judge / absorb step
 *   ledger.json                   head state: current versions, last epoch, counters
 *   versions/<kind>/<name>/       adopted asset files, copied on every absorb
 *   snapshots/<epochId>/          pre-epoch copy of every managed asset (Lifeline)
 *   library/<kind>/INDEX.md       experience library (cue/lesson/evidence/confidence)
 *   probes/<id>.json              probe cases (task text + optional input replay)
 *
 * Writes are atomic (tmp file + rename) so a crash never leaves a torn file.
 * Receipts are the RSIComposer "回执": every step records what ran, what it
 * changed, what it cost, so an interrupted epoch can be resumed or audited.
 */

export const STATE_DIR_NAME = 'self-evolve'

export interface Receipt {
  id: string
  epoch: string
  step: 'snapshot' | 'propose' | 'validate' | 'probe' | 'judge' | 'absorb' | 'reflect'
  at: string
  kind?: string
  name?: string
  candidate?: string
  outcome: string
  detail: string
  edits?: Record<string, string>
  cost?: { provider: string; model: string; usage?: Record<string, number> }
  dry?: boolean
}

export interface LedgerEntry {
  kind: string
  name: string
  version: number
  adoptedAt: string
  epoch: string
  hash: string
}

export interface Ledger {
  entries: LedgerEntry[]
  lastEpoch: string
  epochs: number
  receipts: number
}

export interface LibraryEntry {
  kind: string
  cue: string
  lesson: string
  evidence: string
  confidence?: string
  at: string
}

export interface ProbeCase {
  id: string
  kind: AssetKindName
  task: string
  /** Optional tool-input replay: drives deterministic probes without a model. */
  toolCalls?: { tool: string; arguments: Record<string, unknown> }[]
  at: string
}

/** Persistent state for the automatic-evolution layer. */
export interface AutoState {
  /** kind:name -> recorded tool failures (the trigger signal). */
  failures: Record<string, { count: number; lastAt: string; lastError: string }>
  /** kind:name -> last automatic epoch time (cooldown). */
  lastAutoEpochAt: Record<string, string>
  day: { date: string; count: number }
  sessionEpochs: number
}

/** Kind identity in persisted records; open (built-ins + customAssets ids). */
export type AssetKindName = string

const ASSET_KINDS: AssetKindName[] = ['skill', 'tool', 'agent', 'prompt']

export function defaultDshHome(): string {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

export function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

export function assetNameOf(kind: AssetKindName, name: string): string {
  return `${kind}:${name}`
}

async function atomicWrite(file: string, text: string): Promise<void> {
  const tmp = file + `.tmp-${randomUUID().slice(0, 8)}`
  await writeFile(tmp, text, 'utf8')
  await rename(tmp, file)
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch {
    return fallback
  }
}

export class Store {
  readonly stateDir: string

  constructor(stateDir: string) {
    this.stateDir = stateDir || join(defaultDshHome(), STATE_DIR_NAME)
  }

  path(...segments: string[]): string {
    return resolve(this.stateDir, ...segments)
  }

  async ensure(): Promise<void> {
    for (const kind of ASSET_KINDS) {
      await mkdir(this.path('versions', kind), { recursive: true })
      await mkdir(this.path('library', kind), { recursive: true })
    }
    await mkdir(this.path('receipts'), { recursive: true })
    await mkdir(this.path('snapshots'), { recursive: true })
    await mkdir(this.path('probes'), { recursive: true })
  }

  // ---- receipts -----------------------------------------------------------

  async writeReceipt(receipt: Receipt): Promise<void> {
    await mkdir(this.path('receipts'), { recursive: true })
    await atomicWrite(
      this.path('receipts', `${receipt.id}.json`),
      JSON.stringify(receipt, null, 2) + '\n',
    )
  }

  async receipts(): Promise<Receipt[]> {
    try {
      const names = (await readdir(this.path('receipts'))).filter((n) => n.endsWith('.json'))
      const out: Receipt[] = []
      for (const name of names.sort()) {
        const r = await readJson<Receipt | null>(this.path('receipts', name), null)
        if (r) out.push(r)
      }
      return out
    } catch {
      return []
    }
  }

  // ---- ledger (current versions) -----------------------------------------

  async loadLedger(): Promise<Ledger> {
    return readJson<Ledger>(this.path('ledger.json'), {
      entries: [],
      lastEpoch: '',
      epochs: 0,
      receipts: 0,
    })
  }

  async saveLedger(ledger: Ledger): Promise<void> {
    await this.ensure()
    await atomicWrite(this.path('ledger.json'), JSON.stringify(ledger, null, 2) + '\n')
  }

  // ---- versioned assets (DarwinAgent-style: every adopted version kept) ---

  async versionDir(kind: AssetKindName, name: string): Promise<string> {
    const dir = this.path('versions', kind, name)
    await mkdir(dir, { recursive: true })
    return dir
  }

  async saveVersion(
    kind: AssetKindName,
    name: string,
    version: number,
    files: Record<string, string>,
  ): Promise<void> {
    const dir = this.path('versions', kind, name, `v${String(version).padStart(4, '0')}`)
    await mkdir(dir, { recursive: true })
    for (const [rel, content] of Object.entries(files)) {
      if (rel.includes('..') || rel.startsWith('/')) {
        throw new Error(`version path escapes: ${rel}`)
      }
      const target = join(dir, ...rel.split('/'))
      await mkdir(join(dir, ...rel.split('/').slice(0, -1)), { recursive: true })
      await atomicWrite(target, content)
    }
  }

  async readVersion(
    kind: AssetKindName,
    name: string,
    version: number,
  ): Promise<Record<string, string>> {
    const dir = this.path('versions', kind, name, `v${String(version).padStart(4, '0')}`)
    return readTree(dir)
  }

  // ---- snapshots (GBase Lifeline: one-click rollback) ---------------------

  /** kind -> name -> rel-path -> content */
  async writeSnapshot(
    epoch: string,
    assets: Record<string, Record<string, Record<string, string>>>,
  ): Promise<string> {
    const dir = this.path('snapshots', epoch)
    await mkdir(dir, { recursive: true })
    await atomicWrite(
      join(dir, 'assets.json'),
      JSON.stringify({ at: new Date().toISOString(), assets }, null, 2) + '\n',
    )
    return dir
  }

  /** kind -> name -> rel-path -> content */
  async readSnapshot(
    epoch: string,
  ): Promise<Record<string, Record<string, Record<string, string>>>> {
    const data = await readJson<{
      assets: Record<string, Record<string, Record<string, string>>>
    }>(this.path('snapshots', epoch, 'assets.json'), { assets: {} })
    return data.assets
  }

  async snapshotEpochs(): Promise<string[]> {
    try {
      return (await readdir(this.path('snapshots'))).sort()
    } catch {
      return []
    }
  }

  // ---- experience library (Harness² library / DarwinAgent wiki) ----------

  /** The INDEX.md text for one kind, or '' when empty. */
  async libraryIndex(kind: AssetKindName): Promise<string> {
    try {
      return await readFile(this.path('library', kind, 'INDEX.md'), 'utf8')
    } catch {
      return ''
    }
  }

  async addLibraryEntry(
    kind: AssetKindName,
    entry: LibraryEntry,
    maxEntries: number,
  ): Promise<void> {
    const existing = await this.libraryIndex(kind)
    const splitAt = existing.indexOf('\n## ')
    const header =
      splitAt < 0
        ? existing || ''
        : existing.slice(0, splitAt)
    const rest = splitAt < 0 ? '' : existing.slice(splitAt)
    const block = [
      `## ${entry.at}`,
      `- **cue**: ${entry.cue}`,
      `- **lesson**: ${entry.lesson}`,
      `- **evidence**: ${entry.evidence}`,
      ...(entry.confidence ? [`- **confidence**: ${entry.confidence}`] : []),
      '',
    ].join('\n')
    const headerText = header.trim()
      ? header
      : `# Library — ${kind}\n\nEach entry is one adopted improvement of this kind, kept to guide later proposals. Older entries drop first.\n`
    const prior = (rest.match(/\n## [\s\S]*?(?=\n## |$)/g) ?? []).map((s) => s.replace(/^\n/, ''))
    const kept = [block, ...prior].slice(0, Math.max(1, maxEntries))
    await mkdir(this.path('library', kind), { recursive: true })
    await atomicWrite(
      this.path('library', kind, 'INDEX.md'),
      headerText.trimEnd() + '\n' + kept.join('\n') + '\n',
    )
  }

  // ---- automatic-evolution state -------------------------------------------

  async loadAutoState(): Promise<AutoState> {
    return readJson<AutoState>(this.path('auto-state.json'), {
      failures: {},
      lastAutoEpochAt: {},
      day: { date: '', count: 0 },
      sessionEpochs: 0,
    })
  }

  async saveAutoState(state: AutoState): Promise<void> {
    await this.ensure()
    await atomicWrite(this.path('auto-state.json'), JSON.stringify(state, null, 2) + '\n')
  }

  // ---- probe cases --------------------------------------------------------

  async saveProbe(probe: ProbeCase): Promise<void> {
    await mkdir(this.path('probes'), { recursive: true })
    await atomicWrite(this.path('probes', `${probe.id}.json`), JSON.stringify(probe, null, 2) + '\n')
  }

  async removeProbe(id: string): Promise<boolean> {
    try {
      await rm(this.path('probes', `${id}.json`), { force: true })
      return true
    } catch {
      return false
    }
  }

  async probes(): Promise<ProbeCase[]> {
    try {
      const names = (await readdir(this.path('probes'))).filter((n) => n.endsWith('.json'))
      const out: ProbeCase[] = []
      for (const name of names.sort()) {
        const p = await readJson<ProbeCase | null>(this.path('probes', name), null)
        if (p) out.push(p)
      }
      return out
    } catch {
      return []
    }
  }
}

/** Read every regular file under `dir` as a rel-path -> content tree. */
export async function readTree(dir: string, seedFile?: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  if (seedFile) {
    try {
      const content = await readFile(seedFile, 'utf8')
      if (content.trim()) out['INDEX.md'] = content
    } catch {}
  }
  const walk = async (current: string, prefix: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const abs = join(current, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        await walk(abs, rel)
      } else if (entry.isFile()) {
        try {
          out[rel] = await readFile(abs, 'utf8')
        } catch {}
      }
    }
  }
  await walk(dir, '')
  return out
}

/** Write a rel-path -> content tree under `dir`; rejects path escapes. */
export async function writeTree(dir: string, tree: Record<string, string>): Promise<void> {
  await mkdir(dir, { recursive: true })
  for (const [rel, content] of Object.entries(tree)) {
    if (rel.includes('..') || rel.startsWith('/') || rel.includes('\\')) {
      throw new Error(`tree path escapes: ${rel}`)
    }
    const target = join(dir, ...rel.split('/'))
    await mkdir(join(dir, ...rel.split('/').slice(0, -1)), { recursive: true })
    await atomicWrite(target, content)
  }
}

export function newEpochId(): string {
  return `e${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${randomUUID().slice(0, 6)}`
}
