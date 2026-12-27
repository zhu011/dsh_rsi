import type { Context } from '@deepseek-ai/cordis'
import type { Config } from '../config'
import { SkillAdapter } from './skill'
import { ToolAdapter } from './tool'
import { AgentAdapter } from './agent'
import { PromptAdapter } from './prompt'
import { FileAdapter } from './file'
import { PresetFileAdapter } from './preset-file'
import type { KindAdapter } from './types'

export type { KindAdapter, ProbeStyle } from './types'

/**
 * KindRegistry — the open evolvable surface. Built-ins plus one FileAdapter
 * per `customAssets` entry. Boot fails loudly when an enabled kind has no
 * adapter; other DSH plugins can extend the surface via `register`.
 */
export class KindRegistry {
  private readonly adapters = new Map<string, KindAdapter>()

  constructor(
    ctx: Context,
    config: Config,
    managedDir: string,
  ) {
    for (const adapter of [
      new SkillAdapter(ctx, config),
      new ToolAdapter(ctx, config),
      new AgentAdapter(ctx, config),
      new PromptAdapter(ctx, config),
    ]) {
      this.adapters.set(adapter.kind, adapter)
    }
    for (const spec of config.customAssets) {
      const adapter = new FileAdapter(ctx, spec, managedDir)
      this.adapters.set(adapter.kind, adapter)
    }
    if (config.presetFiles.length) {
      const presetAdapter = new PresetFileAdapter(ctx, config, managedDir)
      this.adapters.set(presetAdapter.kind, presetAdapter)
    }
    for (const kind of config.assets) {
      if (!this.adapters.has(kind)) {
        throw new Error(
          `asset kind ${JSON.stringify(kind)} has no adapter — use a built-in kind (${[...this.adapters.keys()].join(', ')}) or declare it in customAssets`,
        )
      }
    }
  }

  /** Register an additional kind (open extension for other plugins). */
  register(adapter: KindAdapter): void {
    this.adapters.set(adapter.kind, adapter)
  }

  get(kind: string): KindAdapter {
    const adapter = this.adapters.get(kind)
    if (!adapter) throw new Error(`unknown asset kind ${JSON.stringify(kind)}`)
    return adapter
  }

  has(kind: string): boolean {
    return this.adapters.has(kind)
  }

  kinds(): string[] {
    return [...this.adapters.keys()]
  }
}
