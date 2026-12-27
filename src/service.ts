import { Service, type Context } from '@deepseek-ai/cordis'
import type { AssetKind, Config } from './config'
import { Absorber } from './absorb'
import { AutoEvolver } from './auto'
import { EvolutionLoop, type EpochRequest, type EpochResult, type LoopDeps } from './loop'
import { KindRegistry } from './kinds'
import { LlmClient, resolveLlmRoute } from './llm-client'
import type { ProbeEnv } from './probe'
import type { AutoState, ProbeCase } from './store'
import { Store } from './store'
import { toolDefinitionFromRaw, type ToolsRuntimeShape } from './tool-factory'
import { join } from 'node:path'

declare module '@deepseek-ai/cordis' {
  interface Context {
    selfEvolve: SelfEvolveService
  }
  interface Events {
    'self-evolve/note'(detail: string): void
    'self-evolve/epoch'(result: EpochResult): void
  }
}

export interface EvolveStatus {
  stateDir: string
  managedDir: string
  skillDirs: string[]
  assets: AssetKind[]
  ledger: { kind: string; name: string; version: number; adoptedAt: string; epoch: string }[]
  snapshots: string[]
  probes: ProbeCase[]
  recentReceipts: { id: string; step: string; outcome: string; detail: string; at: string }[]
  consecutiveNoAdopt: number
  autoEvolve: AutoState & { policy: AutoEvolvePolicy }
}

export interface AutoEvolvePolicy {
  enabled: boolean
  errorThreshold: number
  intervalMinutes: number
  cooldownMinutes: number
  absorb: 'auto' | 'never'
  maxEpochsPerSession: number
  maxEpochsPerDay: number
}

/** Monotonic suffix for probe session ids (see buildAgentLoopEnv). */
let probeSessionSeq = 0

/** Structural view of the subagent runtime used by agent-loop probes. */
interface SubagentsRuntime {
  startActivation(input: {
    provider: string
    label: string
    /** Reserved child session id (local backends); unique ids keep repeated probe runs from colliding with persisted sessions. */
    childId?: string
    request: {
      prompt: { type: 'text'; text: string }[]
      parent: unknown
      cwd?: string
      agentPreset?: string
      maxDepth?: number
    }
    signal?: AbortSignal
    delivery: 'caller'
  }): Promise<{
    childId: unknown
    result: Promise<{ output?: { type: string; text?: string }[]; stopReason?: unknown }>
    dispose(): Promise<unknown>
  }>
}

interface SkillsRuntime {
  register(s: {
    name: string
    description: string
    content: string
    source: string
    invocation: { modelInvocable: boolean; userInvocable: boolean }
  }): () => void
}

interface PresetsRuntime {
  register(d: {
    id: string
    name: string
    description: string
    order: number
    plugins: unknown[]
  }): Promise<() => Promise<void>>
}

interface SessionEventLike {
  type: string
  name?: string
  arguments?: string
  content?: unknown
  isError?: boolean
  reason?: { kind?: string }
  error?: { message?: string }
}

/**
 * The Controller of the RSIComposer split. One service instance owns the
 * whole evolution pipeline; the model-facing tools (`evolve_*`) are thin
 * callers. The Lab half is the probe environment this service builds —
 * deterministic tool replay for tool assets, real agent-loop rollouts with
 * trajectory capture for skill/agent assets (Harness²-style probing), and
 * single-shot behavioral probes as the fallback.
 */
export class SelfEvolveService extends Service {
  static inject = ['llm']

  readonly store: Store
  readonly config: Config
  readonly registry: KindRegistry
  private readonly loop: EvolutionLoop
  private readonly absorber: Absorber
  private readonly client: LlmClient
  private readonly auto: AutoEvolver
  private consecutiveNoAdopt = 0
  private probeParent: { agent: unknown } | null = null

  constructor(ctx: Context, config: Config) {
    super(ctx, 'selfEvolve')
    this.config = config
    this.store = new Store(this.config.stateDir)
    this.registry = new KindRegistry(ctx, config, config.managedDir || this.store.path('assets'))
    this.client = new LlmClient(ctx, config.reasoningEffort)
    this.absorber = new Absorber(this.store, this.config, this.registry)
    const onEvent = (evt: { type: string; detail: string }) => {
      if (evt.type === 'note') ctx.emit('self-evolve/note', evt.detail)
    }
    const deps: LoopDeps = {
      ctx,
      store: this.store,
      config: this.config,
      absorber: this.absorber,
      registry: this.registry,
      llm: { propose: this.client, judge: this.client, probe: this.client },
      probeEnvFor: (candidate) => this.buildProbeEnv(candidate),
      baseProbeEnvFor: (target) => this.buildProbeEnv(target, false),
      onEvent,
    }
    this.loop = new EvolutionLoop(deps)
    this.auto = new AutoEvolver(ctx, this, this.store, this.config.autoEvolve)
    void this.store.ensure()
    // The failure listener waits on the tools service in a child fiber;
    // the timer attaches immediately.
    ctx.plugin({
      name: 'dsh-self-evolve-auto',
      inject: ['tools'],
      apply: async () => {
        await this.auto.attach()
      },
    })
  }

  // ---- model-facing operations --------------------------------------------

  async evolve(request: EpochRequest): Promise<EpochResult> {
    const result = await this.loop.run(request)
    this.consecutiveNoAdopt = result.adopted.length === 0 ? this.consecutiveNoAdopt + 1 : 0
    this.ctx.emit('self-evolve/epoch', result)
    return result
  }

  /** Propose + probe + judge only: nothing written, receipts marked dry. */
  proposeOnly(request: Omit<EpochRequest, 'dry'>): Promise<EpochResult> {
    return this.evolve({ ...request, dry: true })
  }

  async addProbe(probe: Omit<ProbeCase, 'at'> & { at?: string }): Promise<ProbeCase> {
    const full: ProbeCase = {
      ...probe,
      at: probe.at ?? new Date().toISOString(),
    }
    await this.store.saveProbe(full)
    return full
  }

  async rollback(epoch: string): Promise<{ notes: string[] }> {
    const snapshot = await this.store.readSnapshot(epoch)
    const created = await this.assetsCreatedSince(epoch)
    const notes = await this.absorber.rollback(snapshot, created)
    this.ctx.emit('self-evolve/note', `rollback ${epoch}: ${notes.length} actions`)
    return { notes }
  }

  async status(): Promise<EvolveStatus> {
    const ledger = await this.store.loadLedger()
    const receipts = (await this.store.receipts()).slice(-10).reverse()
    const autoState = await this.auto.status()
    const { autoEvolve } = this.config
    return {
      stateDir: this.store.stateDir,
      managedDir: this.config.managedDir || this.store.path('assets'),
      skillDirs: this.config.skillDirs,
      assets: [...this.config.assets],
      ledger: ledger.entries,
      snapshots: (await this.store.snapshotEpochs()).slice(-10),
      probes: await this.store.probes(),
      recentReceipts: receipts.map((r) => ({
        id: r.id,
        step: r.step,
        outcome: r.outcome,
        detail: r.detail.slice(0, 300),
        at: r.at,
      })),
      consecutiveNoAdopt: this.consecutiveNoAdopt,
      autoEvolve: {
        ...autoState,
        policy: {
          enabled: autoEvolve.enabled,
          errorThreshold: autoEvolve.errorThreshold,
          intervalMinutes: autoEvolve.intervalMinutes,
          cooldownMinutes: autoEvolve.cooldownMinutes,
          absorb: autoEvolve.absorb,
          maxEpochsPerSession: autoEvolve.maxEpochsPerSession,
          maxEpochsPerDay: autoEvolve.maxEpochsPerDay,
        },
      },
    }
  }

  // ---- Lab: probe environment ----------------------------------------------

  private buildProbeEnv(
    candidate: {
      kind: AssetKind
      name: string
      tree: Record<string, string>
      content: string
    },
    registerCandidate = true,
  ): ProbeEnv {
    const { kind, name } = candidate
    const style = this.registry.get(kind).probeStyle
    if (style === 'replay') {
      return this.buildBehavioralEnv(candidate, registerCandidate)
    }
    if (style === 'agentLoop') {
      const agentLoopCfg = this.config.probe.agentLoop
      const subagents = this.ctx.get('subagents') as SubagentsRuntime | undefined
      if (agentLoopCfg.enabled && subagents !== undefined) {
        try {
          return this.buildAgentLoopEnv(kind, name, candidate, subagents, agentLoopCfg, registerCandidate)
        } catch (exc) {
          console.log(`[dsh-self-evolve] agent-loop probe unavailable for ${kind}:${name}, falling back to behavioral probe (${(exc as Error).message})`)
        }
      }
    }
    return this.buildBehavioralEnv(candidate, registerCandidate)
  }

  /** Fallback (and prompt default): single-shot model probe + tool replay. */
  private buildBehavioralEnv(
    candidate: { tree: Record<string, string>; content: string },
    registerCandidate = true,
  ): ProbeEnv {
    const config = this.config
    const client = this.client
    return {
      runBehavioral: async (task: string, assetContent: string, signal?: AbortSignal) => {
        const route = resolveLlmRoute(this.ctx, [
          { provider: config.probeProvider, model: config.probeModel },
          { provider: config.proposerProvider, model: config.proposerModel },
        ])
        const reply = await client.chat({
          provider: route.provider,
          model: route.model,
          system: `You are completing a task. Follow the asset instructions when present.\n\n${assetContent.slice(0, 16_000)}`,
          messages: [{ role: 'user', text: task }],
          // 8192 (was 4096): a reasoning-heavy route default spends the reply
          // budget thinking and returns an empty text at 4096; setting
          // config.reasoningEffort (e.g. 'off') also removes the pressure.
          maxTokens: 8192,
          signal,
        })
        return reply.text
      },
      runToolReplay: async (
        toolName: string,
        calls: { tool: string; arguments: Record<string, unknown> }[],
        useCandidate: boolean,
      ): Promise<string[]> => {
        const tools = this.ctx.get('tools') as ToolsRuntimeShape | undefined
        if (!tools) throw new Error('tools service unavailable for replay probe')
        let dispose: (() => void) | null = null
        try {
          if (useCandidate && registerCandidate) {
            const tree =
              candidate.tree[`${toolName}.json`] !== undefined
                ? candidate.tree
                : { [`${toolName}.json`]: candidate.content }
            dispose = registerToolFromTree(tools, tree)
          }
          const outputs: string[] = []
          for (const call of calls) {
            const result = await tools.execute({
              calls: [
                {
                  type: 'tool-call',
                  id: `probe-${toolName}-${Math.random().toString(36).slice(2, 10)}`,
                  name: call.tool,
                  arguments: JSON.stringify(call.arguments ?? {}),
                },
              ],
            })
            for (const entry of result.results) {
              const text = (entry.result?.content ?? [])
                .filter((b) => b.type === 'text')
                .map((b) => b.text ?? '')
                .join('')
              outputs.push(text || '(empty)')
            }
          }
          return outputs
        } finally {
          dispose?.()
        }
      },
    }
  }

  /** Harness²-style rollout: a real agent turn with trajectory capture. */
  private buildAgentLoopEnv(
    kind: AssetKind,
    name: string,
    candidate: { tree: Record<string, string>; content: string },
    subagents: SubagentsRuntime,
    cfg: { enabled: boolean; provider: string; cwd: string; timeoutMs: number },
    registerCandidate = true,
  ): ProbeEnv {
    const ctx = this.ctx as Context & {
      on: (name: string, cb: (session: { id: unknown }, event: SessionEventLike) => void) => () => void
    }
    const config = this.config
    return {
      runBehavioral: async (task: string, _assetContent: string, signal?: AbortSignal) => {
        const undo: (() => void | Promise<void>)[] = []
        let presetId: string | undefined
        try {
          // 1) mount the candidate so the child agent sees it (base probes
          //    run against the CURRENT registrations instead)
          const adapter = this.registry.get(kind)
          if (registerCandidate && adapter.mountAgentPreset) {
            const mounted = await adapter.mountAgentPreset(name, candidate.tree)
            if (mounted) {
              presetId = mounted.presetId
              undo.push(mounted.undo)
            }
          } else if (registerCandidate && adapter.mountCandidate) {
            undo.push(await adapter.mountCandidate(name, candidate.tree))
          }
          // 2) a parent agent for lineage (created once, lazily)
          const parent = await this.getProbeParent()
          // 3) run the real agent loop on the probe task
          const cwd = cfg.cwd || join(this.config.managedDir || this.store.path('assets'), 'probe-work')
          const activation = await subagents.startActivation({
            provider: cfg.provider,
            label: `evolve-probe:${kind}:${name}`,
            // Unique reserved child id: auto-minted ids ("session-N") collide
            // with persisted sessions from earlier probe runs and the whole
            // probe fails with SessionAlreadyExistsError. Local backends only.
            ...(cfg.provider === 'spawn'
              ? { childId: `evolve-probe-${kind}-${name}-${Date.now().toString(36)}-${(probeSessionSeq += 1).toString(36)}` }
              : {}),
            request: {
              prompt: [
                {
                  type: 'text',
                  text:
                    kind === 'skill'
                      ? `Use the skill "${name}" while completing this task.\n\n${task}`
                      : task,
                },
              ],
              parent,
              cwd,
              ...(presetId !== undefined ? { agentPreset: presetId } : {}),
              maxDepth: 0,
            },
            signal,
            delivery: 'caller',
          })
          // 4) capture the trajectory ([ACTION]/[OBSERVATION]/[ERROR] grammar)
          const lines: string[] = []
          const off = ctx.on('session/event', (session, event) => {
            if (String(session.id) !== String(activation.childId)) return
            const line = renderTrajectoryLine(event)
            if (line && totalLineChars(lines) < 6000) lines.push(line)
          })
          const timeout = new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error(`agent-loop probe timed out after ${cfg.timeoutMs}ms`)), cfg.timeoutMs)
          })
          try {
            const result = await Promise.race([activation.result, timeout])
            const output = (result.output ?? [])
              .filter((b) => b.type === 'text')
              .map((b) => b.text ?? '')
              .join('')
            const stop = result.stopReason
            const stopText = stop && typeof stop === 'object' && 'kind' in stop ? (stop as { kind: string }).kind : String(stop ?? '')
            const trajectory = lines.join('\n')
            return [
              `[OUTPUT] ${output.slice(0, 4000) || '(no output)'}`,
              `[STOP] ${stopText || 'unknown'}`,
              ...(trajectory ? [`[TRAJECTORY]\n${trajectory}`] : []),
            ].join('\n')
          } finally {
            off()
            await activation.dispose().catch(() => {})
          }
        } finally {
          for (const undoer of undo) {
            try {
              await undoer()
            } catch {}
          }
        }
      },
      runToolReplay: async (
        toolName: string,
        calls: { tool: string; arguments: Record<string, unknown> }[],
        useCandidate: boolean,
      ): Promise<string[]> => {
        const tools = this.ctx.get('tools') as ToolsRuntimeShape | undefined
        if (!tools) throw new Error('tools service unavailable for replay probe')
        let dispose: (() => void) | null = null
        try {
          if (useCandidate && registerCandidate) {
            const tree =
              candidate.tree[`${toolName}.json`] !== undefined
                ? candidate.tree
                : { [`${toolName}.json`]: candidate.content }
            dispose = registerToolFromTree(tools, tree)
          }
          const outputs: string[] = []
          for (const call of calls) {
            const result = await tools.execute({
              calls: [
                {
                  type: 'tool-call',
                  id: `probe-${toolName}-${Math.random().toString(36).slice(2, 10)}`,
                  name: call.tool,
                  arguments: JSON.stringify(call.arguments ?? {}),
                },
              ],
            })
            for (const entry of result.results) {
              const text = (entry.result?.content ?? [])
                .filter((b) => b.type === 'text')
                .map((b) => b.text ?? '')
                .join('')
              outputs.push(text || '(empty)')
            }
          }
          return outputs
        } finally {
          dispose?.()
        }
      },
    }
  }

  /** The once-per-service parent agent for probe lineages. */
  private async getProbeParent(): Promise<unknown> {
    if (this.probeParent) return this.probeParent.agent
    const agents = this.ctx.get('agents') as
      | { create: (o: { sessionId: unknown }) => Promise<{ agent: unknown; dispose: () => unknown }> }
      | undefined
    const sessions = this.ctx.get('sessions') as
      | { create: (id?: unknown) => { id: unknown } }
      | undefined
    if (!agents || !sessions) {
      throw new Error('agents/sessions services unavailable for agent-loop probe')
    }
    // Unique explicit id: auto-minted ids collide with persisted sessions
    // from earlier boots (SessionAlreadyExistsError), failing every probe.
    const session = sessions.create(`evolve-probe-parent-${Date.now().toString(36)}`)
    const handle = await agents.create({ sessionId: session.id })
    this.probeParent = { agent: handle.agent }
    this.ctx.effect(() => () => void handle.dispose())
    return handle.agent
  }

  private async assetsCreatedSince(epoch: string): Promise<string[]> {
    const ledger = await this.store.loadLedger()
    return ledger.entries
      .filter((e) => e.epoch && e.epoch > epoch)
      .map((e) => `${e.kind}:${e.name}`)
  }
}

/** Temporarily register a candidate tool definition from its asset tree. */
export function registerToolFromTree(tools: ToolsRuntimeShape, tree: Record<string, string>): () => void {
  const rel = Object.keys(tree).find((k) => k.endsWith('.json'))
  if (!rel) throw new Error('candidate tool tree has no .json definition')
  return tools.register(toolDefinitionFromRaw(tree[rel]!, tools))
}

/** Read the current on-disk content of an asset (status helper). */
export async function currentAsset(
  registry: KindRegistry,
  config: Config,
  store: Store,
  kind: AssetKind,
  name: string,
): Promise<string | null> {
  const root =
    kind === 'skill'
      ? config.skillDirs[0] || join(config.managedDir || store.path('assets'), 'skills')
      : config.managedDir || store.path('assets')
  const asset = await registry.get(kind).readAsset(name, root)
  return asset?.files[0]?.content ?? null
}

/** Harness²-style trajectory line for one session event. */
function renderTrajectoryLine(event: SessionEventLike): string | null {
  switch (event.type) {
    case 'tool/call':
      return `[ACTION] tool ${event.name ?? '?'}(${String(event.arguments ?? '').slice(0, 200)})`
    case 'tool/result': {
      const text = extractContentText(event.content)
      const marker = event.isError ? 'ERROR' : 'ok'
      return `[OBSERVATION] ${marker}: ${text.slice(0, 300)}`
    }
    case 'turn/end':
      return `[END] ${event.reason?.kind ?? 'unknown'}`
    default:
      return null
  }
}

function extractContentText(content: unknown): string {
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && typeof b === 'object' && (b as { type?: string }).type === 'text')
      .map((b) => (b as { text?: string }).text ?? '')
      .join(' ')
  }
  if (typeof content === 'string') return content
  return ''
}

function totalLineChars(lines: string[]): number {
  return lines.reduce((n, l) => n + l.length, 0)
}
