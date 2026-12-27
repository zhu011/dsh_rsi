import type { Context } from '@deepseek-ai/cordis'
import { SelfEvolveService } from './service'
import { registerEvolveTools } from './tools'
import { registerUiApi } from './ui-api'
import { Config as ConfigSchema, type Config } from './config'

export { Config } from './config'
export type { Config as SelfEvolveConfig } from './config'

export const name = 'dsh-self-evolve'

/**
 * dsh-self-evolve — a self-evolution plugin for DeepSeek Harness.
 *
 * The service is the Controller of an RSIComposer-style split: it decides
 * what to propose, probes candidates in the Lab, adopts only judge-approved
 * edits, and distills each adoption into an experience library that guides
 * later proposals. Skills, declarative tools, agent presets and
 * system-prompt sections are all evolvable; the loop's own stage prompts are
 * evolvable too (the harness-level recursion).
 *
 * Design references: Harness² (Propose-Probe-Compose + experience library),
 * RSIComposer (Controller/Lab + receipts), RRSI (budget annealing, critic,
 * pruner), RSIHub (guardrails outside the mutable surface), DarwinAgent
 * (versioned assets), GBase (Lifeline snapshots + rollback).
 */
export default class SelfEvolvePlugin extends SelfEvolveService {
  static inject = ['llm']
  // Class-form plugins read their schema from the STATIC Config property
  // (fiber runtime: `plugin.Config`), not from a module named export.
  static Config = ConfigSchema

  constructor(ctx: Context, config: Config) {
    super(ctx, config)
    console.log(
      `[dsh-self-evolve] loaded: assets=[${config.assets.join(',')}] state=${config.stateDir || '~/.dsh/self-evolve'}`,
    )
    // Tools load in a child fiber so the plugin itself only requires `llm`;
    // the child waits for the tools service before registering.
    ctx.plugin({
      name: 'dsh-self-evolve-tools',
      inject: ['tools'],
      async apply(toolCtx: Context) {
        await registerEvolveTools(toolCtx, ctx.selfEvolve)
        console.log('[dsh-self-evolve] tools registered: evolve_status/epoch/propose/rollback/add_probe')
      },
    })
    // Panel data API: waits for the web server (web compositions only).
    ctx.plugin({
      name: 'dsh-self-evolve-ui-api',
      inject: ['webServer'],
      apply: (wsCtx: Context) => {
        const unregister = registerUiApi(wsCtx, ctx.selfEvolve)
        wsCtx.effect(() => unregister)
        console.log('[dsh-self-evolve] panel API: /api/self-evolve')
      },
    })
  }
}
