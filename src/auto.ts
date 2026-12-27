import type { Context } from '@deepseek-ai/cordis'
import type { AssetKind, AutoEvolveConfig } from './config'
import type { SelfEvolveService } from './service'
import type { AutoState, Store } from './store'
import { TurnTracker, type SessionEventLike } from './turn-tracker'

/**
 * Automatic-evolution layer — turns the on-demand loop into a background
 * self-improver with three triggers and hard budgets:
 *
 *  1. tool-failure trigger: every `tools/result` failure of an evolved tool
 *     asset increments its counter; at the threshold an epoch targets it.
 *     The failed call's real arguments seed a probe case first, so the epoch
 *     has deterministic evidence (DarwinAgent: improvement must be measured).
 *  2. turn-failure trigger: every session turn that ends in error
 *     (`turn/end` reason.kind === 'error') is attributed to the skills the
 *     turn invoked (via the `skill` tool); at the threshold an epoch targets
 *     them. Live-session content is never persisted as a probe case — the
 *     trigger only fires when probe cases of that kind already exist.
 *  3. scheduled trigger: every `intervalMinutes` (0 = off) one epoch evolves
 *     the asset with the most recorded failures, else the least recently
 *     adopted one.
 *
 * Budgets (cooldown per asset, per-session and per-day caps) keep automatic
 * evolution from burning unbounded tokens; every automatic epoch is a normal
 * epoch — receipts, snapshot and rollback apply unchanged.
 */

interface ToolResultEvent {
  name: string
  arguments?: unknown
}

interface ToolResultPayload {
  isError?: boolean
  error?: { message?: string }
}

interface SessionLike {
  id: unknown
}

export class AutoEvolver {
  private state: AutoState | null = null
  private pending = 0
  private readonly turnTracker = new TurnTracker()

  constructor(
    private readonly ctx: Context,
    private readonly service: SelfEvolveService,
    private readonly store: Store,
    private readonly config: AutoEvolveConfig,
  ) {}

  async attach(): Promise<void> {
    if (!this.config.enabled) {
      console.log('[dsh-self-evolve] auto-evolve: disabled by config')
      return
    }
    this.state = await this.store.loadAutoState()

    // trigger 1: failures of tools we own
    this.ctx.on('tools/result', (exec: ToolResultEvent, result: ToolResultPayload) => {
      if (!result?.isError) return
      void this.recordFailure('tool', exec.name, result.error?.message ?? 'tool call failed', exec.arguments)
    })

    // trigger 2: failed turns attributed to skills we own
    this.ctx.on('session/event', (session: SessionLike, event: SessionEventLike) => {
      const failure = this.turnTracker.observe(String(session.id), event)
      if (failure) {
        for (const skillName of failure.skillNames) {
          void this.recordFailure('skill', skillName, failure.errorMessage)
        }
      }
    })
    console.log(
      `[dsh-self-evolve] auto-evolve: error-triggered epochs at ${this.config.errorThreshold} failures (cooldown ${this.config.cooldownMinutes}m, absorb=${this.config.absorb}, budgets ${this.config.maxEpochsPerSession}/session ${this.config.maxEpochsPerDay}/day)`,
    )

    // trigger 3: scheduled epochs
    if (this.config.intervalMinutes > 0) {
      const delay = this.config.intervalMinutes * 60_000
      const withTimer = this.ctx as Context & {
        setInterval?: (callback: () => void, delay: number) => void
      }
      if (withTimer.setInterval) {
        // cordis timers are effects and clean up with the plugin
        withTimer.setInterval(() => void this.scheduledTick(), delay)
      } else {
        const timer = setInterval(() => void this.scheduledTick(), delay)
        this.ctx.effect(() => () => clearInterval(timer))
      }
      this.ctx.emit('self-evolve/note', `auto-evolve: scheduled epochs every ${this.config.intervalMinutes} min`)
    }
  }

  /** Current persisted state (loads lazily when attach was skipped). */
  async status(): Promise<AutoState> {
    this.state ??= await this.store.loadAutoState()
    return this.state
  }

  // ---- failure recording ----------------------------------------------------

  private async recordFailure(
    kind: AssetKind,
    name: string,
    error: string,
    args?: unknown,
  ): Promise<void> {
    const state = await this.status()
    const ledger = await this.store.loadLedger()
    const asset = ledger.entries.find((e) => e.kind === kind && e.name === name)
    if (!asset) return // only assets this plugin owns are evolvable

    const key = `${kind}:${name}`
    const record = (state.failures[key] ??= { count: 0, lastAt: '', lastError: '' })
    record.count += 1
    record.lastAt = new Date().toISOString()
    record.lastError = error.slice(0, 400)
    await this.store.saveAutoState(state)

    if (record.count < this.config.errorThreshold) return

    if (kind === 'tool') {
      // seed a probe case from the real failed arguments (once per day window)
      const existing = await this.store.probes()
      const hasRecent = existing.some(
        (p) => p.kind === 'tool' && p.toolCalls?.[0]?.tool === name && p.at > record.lastAt.slice(0, 10),
      )
      if (!hasRecent) {
        await this.service.addProbe({
          id: `auto-${name}-${Date.now().toString(36)}`,
          kind: 'tool',
          task: `Execute the tool ${name} with the recorded inputs and return a correct, complete result.`,
          toolCalls: [
            {
              tool: name,
              arguments: (args ?? {}) as Record<string, unknown>,
            },
          ],
        })
        this.ctx.emit('self-evolve/note', `auto-evolve: seeded probe from failed ${name} call`)
      }
    } else {
      // skills: never persist live-session content as probe cases; the epoch
      // only runs when probe cases of that kind already exist
      const probes = await this.store.probes()
      if (!probes.some((p) => p.kind === kind)) {
        this.ctx.emit(
          'self-evolve/note',
          `auto-evolve: ${key} failed ${record.count} times but has no probe cases of kind ${kind} — add one with evolve_add_probe to enable automatic epochs`,
        )
        return
      }
    }

    await this.maybeRunEpoch(key, {
      goal:
        kind === 'tool'
          ? `修复工具 ${name} 观察到的失败（第 ${record.count} 次）：${record.lastError.slice(0, 300)}。让工具在这些输入下正确、完整地工作，同时不破坏已有探针用例的行为。`
          : `修复技能 ${name} 观察到的失败（第 ${record.count} 次）：${record.lastError.slice(0, 300)}。让技能在同类任务下不再出现该失败，同时不破坏已有探针用例的行为。`,
    })
  }

  // ---- scheduling -----------------------------------------------------------

  private async scheduledTick(): Promise<void> {
    const state = await this.status()
    const ledger = await this.store.loadLedger()
    if (!ledger.entries.length) return
    // most failures first, else least recently adopted
    const ranked = [...ledger.entries].sort((a, b) => {
      const fa = state.failures[`${a.kind}:${a.name}`]?.count ?? 0
      const fb = state.failures[`${b.kind}:${b.name}`]?.count ?? 0
      if (fa !== fb) return fb - fa
      return a.adoptedAt.localeCompare(b.adoptedAt)
    })
    const target = ranked[0]!
    const key = `${target.kind}:${target.name}`
    const failures = state.failures[key]
    const goal = failures?.count
      ? `改进 ${target.kind} ${target.name}：已记录 ${failures.count} 次失败（最近：${failures.lastError.slice(0, 200)}）。`
      : `在最新探针证据与经验库的基础上改进 ${target.kind} ${target.name}。`
    await this.maybeRunEpoch(key, { goal })
  }

  private async maybeRunEpoch(key: string, request: { goal: string }): Promise<void> {
    const state = await this.status()
    const now = Date.now()
    const last = state.lastAutoEpochAt[key] ? Date.parse(state.lastAutoEpochAt[key]) : 0
    if (now - last < this.config.cooldownMinutes * 60_000) return
    if (this.pending > 0) return // one automatic epoch at a time; the loop serializes anyway
    const today = new Date().toISOString().slice(0, 10)
    if (state.day.date !== today) {
      state.day = { date: today, count: 0 }
    }
    if (
      state.sessionEpochs >= this.config.maxEpochsPerSession ||
      state.day.count >= this.config.maxEpochsPerDay
    ) {
      this.ctx.emit('self-evolve/note', `auto-evolve: budget exhausted (${state.sessionEpochs} this session, ${state.day.count} today)`)
      return
    }

    state.lastAutoEpochAt[key] = new Date().toISOString()
    state.sessionEpochs += 1
    state.day.count += 1
    await this.store.saveAutoState(state)
    const [kind, name] = key.split(':') as [AssetKind, string]
    this.pending += 1
    this.ctx.emit('self-evolve/note', `auto-evolve: epoch started for ${key} (${request.goal.slice(0, 120)}…)`)
    try {
      const result = await this.service.evolve({
        goal: request.goal,
        targets: [{ kind, name }],
        dry: this.config.absorb === 'never',
      })
      this.ctx.emit(
        'self-evolve/note',
        `auto-evolve: epoch ${result.epoch} finished — adopted=${result.adopted.length} decisions=${result.decisions.length}`,
      )
    } catch (exc) {
      this.ctx.emit('self-evolve/note', `auto-evolve: epoch for ${key} failed: ${(exc as Error).message}`)
    } finally {
      this.pending -= 1
    }
  }
}
