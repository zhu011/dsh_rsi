import type { AssetKind, Config } from './config'
import type { KindRegistry } from './kinds'
import type { Store } from './store'
import { assetKey } from './surface'
import { join } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'

/**
 * Absorb stage — the only module that touches DSH runtime registries.
 *
 * Absorption is idempotent and reversible: every registration returns a
 * disposer (kept in `live`), every adopted file is versioned in the store,
 * and `rollback` restores both disk and runtime state from a snapshot.
 * Kind-specific behavior lives in the KindRegistry adapters; this module
 * owns the generic lifecycle (dispose-before-replace, snapshot restore).
 * This is GBase's Lifeline + quality gate collapsed into one place.
 */

export interface Absorbed {
  kind: AssetKind
  name: string
  version: number
  registrations: string[]
}

export class Absorber {
  private readonly live = new Map<string, () => void | Promise<void>>()

  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly registry: KindRegistry,
  ) {}

  async absorb(
    kind: AssetKind,
    name: string,
    tree: Record<string, string>,
    version: number,
  ): Promise<Absorbed> {
    const adapter = this.registry.get(kind)
    const key = assetKey(kind, name)
    await this.dispose(key)
    const registrations = await adapter.absorb(name, tree, version, (disposer) => {
      this.live.set(key, disposer)
    })
    return { kind, name, version, registrations }
  }

  /**
   * Restore runtime + disk state from a snapshot. Unknown previous state is
   * disposed; known current state is rebuilt from the snapshot contents.
   * `createdSince` names assets that did not exist before the snapshot, so
   * their files are removed rather than restored.
   */
  async rollback(
    snapshot: Record<string, Record<string, Record<string, string>>>,
    createdSince: string[] = [],
  ): Promise<string[]> {
    const notes: string[] = []
    // 1) dispose every live registration we own
    for (const [key, dispose] of [...this.live]) {
      try {
        await dispose()
        notes.push(`disposed ${key}`)
      } catch (exc) {
        notes.push(`dispose ${key} failed: ${(exc as Error).message}`)
      }
      this.live.delete(key)
    }
    // 2) remove live files for assets created after the snapshot
    for (const key of createdSince) {
      const [kind, ...rest] = key.split(':')
      const name = rest.join(':')
      const snapshotHad = Boolean((snapshot[kind!] ?? {})[name])
      if (snapshotHad) continue
      try {
        await this.registry.get(kind!).removeFiles(name)
        notes.push(`removed ${key} (created after snapshot)`)
      } catch (exc) {
        notes.push(`remove ${key} failed: ${(exc as Error).message}`)
      }
    }
    // 3) restore disk roots from the snapshot + re-register runtime
    for (const [kind, names] of Object.entries(snapshot)) {
      const adapter = this.registry.get(kind)
      for (const [name, tree] of Object.entries(names)) {
        try {
          await adapter.restoreFiles(name, tree)
        } catch (exc) {
          notes.push(`restore files ${kind}:${name} failed: ${(exc as Error).message}`)
          continue
        }
        try {
          const absorbed = await this.absorb(kind, name, tree, 0)
          notes.push(`restored ${kind}:${name} (${absorbed.registrations.join(', ') || 'files only'})`)
        } catch (exc) {
          notes.push(`restore ${kind}:${name} failed: ${(exc as Error).message}`)
        }
      }
    }
    return notes
  }

  private async dispose(key: string): Promise<void> {
    const previous = this.live.get(key)
    if (previous) {
      try {
        await previous()
      } catch {}
      this.live.delete(key)
    }
  }

  /** Persist the adopted tree under the managed root for `kind:name`. */
  async persistManaged(kind: AssetKind, name: string, tree: Record<string, string>): Promise<void> {
    const managed = this.registry.get(kind).managedRoot(this.config) || this.store.path('assets')
    await mkdir(managed, { recursive: true })
    for (const [rel, content] of Object.entries(tree)) {
      if (rel.includes('..') || rel.startsWith('/') || rel.includes('\\')) {
        throw new Error(`managed path escapes: ${rel}`)
      }
      const target = join(managed, rel)
      await mkdir(join(target, '..'), { recursive: true })
      await writeFile(target, content, 'utf8')
    }
  }
}
