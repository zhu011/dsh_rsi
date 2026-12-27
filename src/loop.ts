import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { AssetKind, Config } from './config'
import type { KindRegistry } from './kinds'
import { resolveLlmRoute, type LlmClient } from './llm-client'
import type { ProbeCase, Receipt, Store } from './store'
import { hashText, newEpochId } from './store'
import { assetKey } from './surface'
import { DEFAULT_PROPOSE_PROMPT, Proposer, type ProposeDimension } from './propose'
import { DEFAULT_JUDGE_PROMPT, runJudge } from './select'
import { DEFAULT_REFLECT_PROMPT, distill } from './reflect'
import { DEFAULT_COMPOSE_PROMPT, runCompose } from './compose'
import { runProbes, type ProbeEnv } from './probe'
import type { Absorber } from './absorb'

/**
 * The evolution loop — Harness²'s task-level recursion reshaped for DSH:
 *
 *   snapshot → evidence → propose (INV+DOM, budgeted) → guardrail → probe →
 *   judge → compose/adopt → absorb → reflect → experience library
 *
 * RSIHub's seven stages sit inside: guardrail + evaluate are OUTSIDE the
 * mutable surface (a candidate cannot touch the judge, the probe set or the
 * validators). RRSI's regularizers run as budget annealing (proposal size
 * shrinks across no-adopt streaks), the pruner (min edit size) and the
 * leak-critic (proposals quoting probe cases are rejected). RSIComposer's
 * receipts make every step auditable and resumable.
 */

export interface EpochTarget {
  kind: AssetKind
  name: string
}

export interface EpochRequest {
  goal: string
  targets?: EpochTarget[]
  probeIds?: string[]
  dry?: boolean
}

export interface EpochResult {
  epoch: string
  targets: EpochTarget[]
  adopted: { kind: AssetKind; name: string; version: number }[]
  decisions: { kind: AssetKind; name: string; candidate: string; chosen: string; why: string }[]
  notes: string[]
  dry: boolean
}

export interface LoopDeps {
  ctx: Context
  store: Store
  config: Config
  absorber: Absorber
  registry: KindRegistry
  llm: {
    propose: LlmClient
    judge: LlmClient
    probe: LlmClient
  }
  /** Built per candidate by the service: replay/behavioral/agent-loop probes. */
  probeEnvFor: (candidate: {
    kind: AssetKind
    name: string
    tree: Record<string, string>
    content: string
  }) => ProbeEnv
  /** The SAME environment without candidate registration — base evidence. */
  baseProbeEnvFor: (target: {
    kind: AssetKind
    name: string
    tree: Record<string, string>
    content: string
  }) => ProbeEnv
  onEvent?: (evt: { type: string; detail: string }) => void
}

export class EvolutionLoop {
  private running: Promise<unknown> | null = null
  private consecutiveNoAdopt = 0

  constructor(private readonly deps: LoopDeps) {}

  /** Serialize epochs; a concurrent request awaits the running one. */
  run(request: EpochRequest): Promise<EpochResult> {
    const task = this.running ? this.running.then(() => this.execute(request)) : this.execute(request)
    this.running = task.catch(() => {})
    return task
  }

  private note(notes: string[], text: string): void {
    notes.push(text)
    this.deps.onEvent?.({ type: 'note', detail: text })
  }

  private async execute(request: EpochRequest): Promise<EpochResult> {
    const { store, config } = this.deps
    const dry = request.dry ?? config.dryRun
    const epoch = newEpochId()
    const notes: string[] = []
    const result: EpochResult = { epoch, targets: [], adopted: [], decisions: [], notes, dry }
    await store.ensure()

    const targets = await this.resolveTargets(request)
    result.targets = targets
    if (!targets.length) {
      const scanDir = config.skillDirs[0] || join(config.managedDir || store.path('assets'), 'skills')
      this.note(
        notes,
        `no evolvable ${request.targets?.length ? 'assets' : 'skills'} matched — discovery is by directory name under ${scanDir} `
        + '(each skill dir needs a SKILL.md whose frontmatter name equals the directory name); check skillDirs config',
      )
      return result
    }

    // 1) snapshot every asset under evolution (Lifeline)
    const snapshot: Record<string, Record<string, Record<string, string>>> = {}
    for (const t of await this.allManagedTargets(targets)) {
      const asset = await this.readBase(t.kind, t.name)
      if (asset) {
        const byKind = (snapshot[t.kind] ??= {})
        byKind[t.name] = asset.tree
      }
    }
    await store.writeSnapshot(epoch, snapshot)
    this.note(notes, `snapshot written for ${Object.values(snapshot).reduce((n, m) => n + Object.keys(m).length, 0)} assets`)

    const probes = (await store.probes()).filter(
      (p) => !request.probeIds || request.probeIds.length === 0 || request.probeIds.includes(p.id),
    )
    const probeTexts = probes.map((p) => p.task)

    const effectiveBudget = Math.max(1, config.maxEditsPerProposal - Math.floor(this.consecutiveNoAdopt / 2))

    // loop prompts are evolvable: a previous epoch may have replaced them
    const proposeTemplate = (await this.promptText('evolve:propose')) || DEFAULT_PROPOSE_PROMPT
    const judgeTemplate = (await this.promptText('evolve:judge')) || DEFAULT_JUDGE_PROMPT
    const composeTemplate = (await this.promptText('evolve:compose')) || DEFAULT_COMPOSE_PROMPT
    const reflectTemplate = (await this.promptText('evolve:reflect')) || DEFAULT_REFLECT_PROMPT
    // Role routes: config fallback chains first, then the harness's
    // agent-default-model, then a loud actionable failure — instead of an
    // empty provider reaching ctx.llm.stream and surfacing later as an
    // opaque "llm call finished with error".
    const proposeRoute = resolveLlmRoute(this.deps.ctx, [
      { provider: config.proposerProvider, model: config.proposerModel },
      { provider: config.probeProvider, model: config.probeModel },
    ])
    const probeRoute = resolveLlmRoute(this.deps.ctx, [
      { provider: config.probeProvider, model: config.probeModel },
      { provider: config.proposerProvider, model: config.proposerModel },
    ])
    const judgeRoute = resolveLlmRoute(this.deps.ctx, [
      { provider: config.judgeProvider, model: config.judgeModel },
      { provider: config.proposerProvider, model: config.proposerModel },
      { provider: config.probeProvider, model: config.probeModel },
    ])

    const proposer = new Proposer(
      this.deps.llm.propose,
      store,
      proposeRoute.provider,
      proposeRoute.model,
      proposeTemplate,
    )

    let anyAdopted = false
    const createdThisEpoch: string[] = []

    for (const target of targets) {
      const { kind, name } = target
      const key = assetKey(kind, name)
      const ledger = await store.loadLedger()
      const existing = ledger.entries.find((e) => e.kind === kind && e.name === name)
      const isNew = !existing
      if (isNew) createdThisEpoch.push(key)

      const base = await this.readBase(kind, name)
      const baseTree = base?.tree ?? {}
      const baseContent = base?.content ?? ''

      // 2) shared base evidence: probe the CURRENT asset once with the SAME
      //    probe environment the candidates use (fair comparison — Harness²'s
      //    shared base set); per-case cache reused by every candidate probe
      const baseEnv = this.deps.baseProbeEnvFor({ kind, name, tree: baseTree, content: baseContent })
      const evidenceRuns = await this.collectBaseEvidence(target, baseContent, probes, epoch, dry, baseEnv)
      const baseCache = new Map(evidenceRuns.map((r) => [r.caseId, r.baseOutput]))
      const evidenceText = evidenceRuns.length
        ? evidenceRuns
          .map(
            (r, i) =>
              `### Case ${i + 1}: ${r.task.slice(0, 300)}\nBase behavior:\n${r.baseOutput.slice(0, 2500)}`,
          )
          .join('\n\n')
        : ''

      const library = await store.libraryIndex(kind)
      const currentText = baseContent.slice(0, 24_000) || '(asset does not exist yet — this proposal creates it)'

      // 3) propose INV + DOM candidates, one guardrail retry each
      const candidates: {
        id: string
        tree: Record<string, string>
        plan: string
        dimension: ProposeDimension
        valid: boolean
      }[] = []
      for (const dimension of ['INV', 'DOM'] as const) {
        let edits: Record<string, string> = {}
        let plan = ''
        try {
          const proposal = await proposer.propose(
            {
              goal: request.goal,
              kind,
              name,
              dimension,
              index: dimension === 'INV' ? 1 : 2,
              count: 2,
              current: currentText,
              evidence: evidenceText,
              library,
              maxEdits: effectiveBudget,
              probeHint: probes.length ? 'probe cases exist; do not quote them' : 'no probe cases recorded yet',
            },
            epoch,
            dry,
          )
          edits = proposal.edits
          plan = proposal.plan
        } catch (exc) {
          const firstError = (exc as Error).message
          this.note(notes, `${dimension} proposal for ${key} rejected: ${firstError}`)
          try {
            const proposal = await proposer.propose(
              {
                goal: request.goal,
                kind,
                name,
                dimension,
                index: dimension === 'INV' ? 1 : 2,
                count: 2,
                current: currentText,
                evidence: `${evidenceText}\n\n# YOUR PREVIOUS ATTEMPT WAS REJECTED\n\n${firstError}\n\nFix the format and reply again.`,
                library,
                maxEdits: effectiveBudget,
                probeHint: probes.length ? 'probe cases exist; do not quote them' : 'no probe cases recorded yet',
              },
              epoch,
              dry,
            )
            edits = proposal.edits
            plan = proposal.plan
          } catch (exc2) {
            this.note(notes, `${dimension} retry for ${key} failed too: ${(exc2 as Error).message}`)
            continue
          }
        }
        // guardrail: schema + leak critic + pruner
        const problem =
          this.deps.registry.get(kind).validate(name, edits, probeTexts) ??
          (this.editSize(edits) < config.minEditChars
            ? `total edit size ${this.editSize(edits)} chars is under the pruner floor of ${config.minEditChars}`
            : null)
        if (problem) {
          this.note(notes, `${dimension} candidate for ${key} failed guardrail: ${problem}`)
          continue
        }
        const id = `cand-${epoch}-${kind}-${name}-${dimension}`
        candidates.push({ id, tree: edits, plan, dimension, valid: true })
      }

      if (!candidates.length) {
        this.note(notes, `${key}: no valid candidates — base kept`)
        continue
      }

      // 4) probe + 5) judge each candidate
      const judged: {
        id: string
        dimension: ProposeDimension
        plan: string
        tree: Record<string, string>
        judged: 'candidate' | 'base' | 'tie'
        judgeWhy: string
        probeSummary: string
      }[] = []
      for (const candidate of candidates) {
        const candidateContent = this.contentOf(kind, name, candidate.tree)
        const probeResult = await runProbes(
          kind,
          name,
          probes,
          { content: baseContent, tree: baseTree },
          { content: candidateContent, tree: candidate.tree },
          this.deps.probeEnvFor({ kind, name, tree: candidate.tree, content: candidateContent }),
          store,
          epoch,
          candidate.id,
          { provider: probeRoute.provider, model: probeRoute.model },
          dry,
          baseCache,
        )
        if (!probeResult.runs.length) {
          this.note(notes, `${candidate.id}: no probe runs completed (${probeResult.error || 'no cases'}) — base kept`)
          continue
        }
        const verdict = await runJudge(
          probeResult.runs,
          this.deps.llm.judge,
          store,
          epoch,
          candidate.id,
          judgeRoute.provider,
          judgeRoute.model,
          judgeTemplate,
          dry,
        )
        result.decisions.push({ kind, name, candidate: candidate.id, chosen: verdict.chosen, why: verdict.why })
        this.note(
          notes,
          `${candidate.id}: judge chose ${verdict.chosen}${verdict.ok ? '' : ' (fallback)'} — ${verdict.why.slice(0, 160)}`,
        )
        judged.push({
          id: candidate.id,
          dimension: candidate.dimension,
          plan: candidate.plan,
          tree: candidate.tree,
          judged: verdict.chosen,
          judgeWhy: verdict.why,
          probeSummary: JSON.stringify(
            probeResult.runs.map((r) => ({ case: r.caseId.slice(0, 40), changed: r.changed, candidateHead: r.candidateOutput.slice(0, 300) })),
            null,
            2,
          ),
        })
      }

      if (!judged.length) {
        this.note(notes, `${key}: no candidate completed probes — base kept`)
        this.consecutiveNoAdopt += 1
        continue
      }

      // 5b) compose: LLM composer over all judged candidates (Harness² aggregate);
      //     falls back to the mechanical merge of judge winners.
      let adoptedEdits: Record<string, string> = {}
      let adoptedWhy = ''
      const composePromptRel = this.deps.registry.get(kind).primaryRel(name)
      const mechanical = (): void => {
        for (const c of judged.filter((j) => j.judged === 'candidate')) {
          for (const [rel, content] of Object.entries(c.tree)) {
            if (adoptedEdits[rel] && adoptedEdits[rel] !== content) {
              this.note(notes, `${c.id}: conflicting edit of ${rel} dropped in merge`)
              continue
            }
            adoptedEdits[rel] = content
          }
          if (!adoptedWhy) adoptedWhy = c.judgeWhy
        }
      }
      if (judged.length >= 2) {
        const composed = await runCompose(
          {
            kind,
            name,
            baseTree,
            candidates: judged.map((j) => ({
              id: j.id,
              dimension: j.dimension,
              plan: j.plan,
              tree: j.tree,
              judged: j.judged,
              judgeWhy: j.judgeWhy,
              probeSummary: j.probeSummary,
            })),
            goal: request.goal,
          },
          this.deps.llm.judge,
          store,
          epoch,
          judgeRoute.provider,
          judgeRoute.model,
          composeTemplate,
          dry,
          composePromptRel,
        )
        if (typeof composed === 'string') {
          this.note(notes, `${key}: compose failed (${composed}) — mechanical merge of judge winners`)
          mechanical()
        } else {
          const problem = this.deps.registry.get(kind).validate(name, composed.tree, probeTexts)
          if (problem || this.editSize(composed.tree) < config.minEditChars) {
            this.note(notes, `${key}: composed tree rejected by guardrail (${problem ?? 'pruner floor'}) — mechanical merge`)
            mechanical()
          } else {
            adoptedEdits = composed.tree
            adoptedWhy = composed.decisions
            this.note(notes, `${key}: composer adopted a merged tree (${composed.decisions.slice(0, 160)}…)`)
          }
        }
      } else {
        mechanical()
      }

      if (Object.keys(adoptedEdits).length === 0) {
        this.note(notes, `${key}: no candidate beat the base — base kept`)
        this.consecutiveNoAdopt += 1
        continue
      }

      // 6) absorb
      const nextVersion = (existing?.version ?? 0) + 1
      this.note(notes, `${key}: adopting composed edits (v${nextVersion})`)
      if (!dry) {
        const absorbed = await this.deps.absorber.absorb(kind, name, adoptedEdits, nextVersion)
        await this.deps.absorber.persistManaged(kind, name, adoptedEdits)
        await store.saveVersion(kind, name, nextVersion, adoptedEdits)
        const hash = hashText(JSON.stringify(adoptedEdits))
        const now = new Date().toISOString()
        const ledger = await store.loadLedger()
        const idx = ledger.entries.findIndex((e) => e.kind === kind && e.name === name)
        const entry = { kind, name, version: nextVersion, adoptedAt: now, epoch, hash }
        if (idx >= 0) ledger.entries[idx] = entry
        else ledger.entries.push(entry)
        ledger.lastEpoch = epoch
        ledger.epochs += 1
        await store.saveLedger(ledger)
        result.adopted.push({ kind, name, version: nextVersion })
        await store.writeReceipt({
          id: `absorb-${epoch}-${kind}-${name}`,
          epoch,
          step: 'absorb',
          at: now,
          kind,
          name,
          outcome: 'adopted',
          detail: `${absorbed.registrations.join(', ')} — ${adoptedWhy.slice(0, 500)}`,
          edits: adoptedEdits,
          dry,
        })
        // 7) reflect into the experience library
        await distill(
          {
            kind,
            name,
            goal: request.goal,
            diff: JSON.stringify(adoptedEdits, null, 2).slice(0, 3000),
            judgeWhy: adoptedWhy,
            probeSummary: notes.slice(-4).join('\n'),
          },
          this.deps.llm.judge,
          store,
          epoch,
          judgeRoute.provider,
          judgeRoute.model,
          reflectTemplate,
          dry,
          config.libraryMaxEntries,
        )
        anyAdopted = true
      } else {
        result.adopted.push({ kind, name, version: nextVersion })
        await store.writeReceipt({
          id: `absorb-${epoch}-${kind}-${name}`,
          epoch,
          step: 'absorb',
          at: new Date().toISOString(),
          kind,
          name,
          outcome: 'dry-run',
          detail: 'dry run — nothing written or registered',
          edits: adoptedEdits,
          dry: true,
        })
      }
    }

    this.consecutiveNoAdopt = anyAdopted ? 0 : this.consecutiveNoAdopt
    if (!anyAdopted && targets.length) {
      this.note(notes, `epoch ${epoch}: no adoption — edit budget anneals to ${Math.max(1, config.maxEditsPerProposal - Math.floor(this.consecutiveNoAdopt / 2))} next epoch`)
    }
    const summary: Receipt = {
      id: `epoch-${epoch}`,
      epoch,
      step: 'snapshot',
      at: new Date().toISOString(),
      outcome: anyAdopted ? 'adopted' : 'no-adoption',
      detail: notes.join('\n').slice(0, 4000),
      dry,
    }
    await store.writeReceipt(summary)
    return result
  }

  private editSize(edits: Record<string, string>): number {
    return Object.values(edits).reduce((n, c) => n + c.length, 0)
  }

  /** Primary file of an asset tree, per kind. */
  private contentOf(kind: AssetKind, name: string, tree: Record<string, string>): string {
    return this.deps.registry.get(kind).contentOf(name, tree)
  }

  /** Current asset state: tree + primary content, from live roots. */
  private async readBase(kind: AssetKind, name: string): Promise<{ tree: Record<string, string>; content: string } | null> {
    const { config, store } = this.deps
    const adapter = this.deps.registry.get(kind)
    const root =
      kind === 'skill'
        ? config.skillDirs[0] || join(config.managedDir || store.path('assets'), 'skills')
        : config.managedDir || store.path('assets')
    const asset = await adapter.readAsset(name, root)
    if (!asset) return null
    const tree = asset.files.reduce((t, f) => ({ ...t, [f.rel]: f.content }), {})
    return { tree, content: adapter.contentOf(name, tree) }
  }

  /** Evolved stage prompt text, or '' when the default still applies. */
  private async promptText(name: string): Promise<string> {
    const { config, store } = this.deps
    const asset = await this.deps.registry.get('prompt').readAsset(name, config.managedDir || store.path('assets'))
    return asset?.files[0]?.content ?? ''
  }

  /** Probe the current asset once per case; shared evidence for proposals. */
  private async collectBaseEvidence(
    target: EpochTarget,
    baseContent: string,
    probes: ProbeCase[],
    epoch: string,
    dry: boolean,
    env: ProbeEnv,
  ): Promise<{ caseId: string; task: string; baseOutput: string }[]> {
    const { config } = this.deps
    const out: { caseId: string; task: string; baseOutput: string }[] = []
    for (const probe of probes.filter((p) => p.kind === target.kind)) {
      if (target.kind === 'tool' && probe.toolCalls?.length) {
        // tool evidence comes from replay; skip here (replay happens per candidate)
        continue
      }
      try {
        const text = await env.runBehavioral(probe.task, baseContent)
        out.push({ caseId: probe.id, task: probe.task, baseOutput: text })
        await this.deps.store.writeReceipt({
          id: `evidence-${epoch}-${target.kind}-${target.name}-${probe.id}`,
          epoch,
          step: 'probe',
          at: new Date().toISOString(),
          kind: target.kind,
          name: target.name,
          outcome: 'base-evidence',
          detail: text.slice(0, 3000),
          cost: { provider: config.probeProvider || config.proposerProvider, model: config.probeModel || config.proposerModel },
          dry,
        })
      } catch (exc) {
        this.deps.onEvent?.({ type: 'note', detail: `base evidence for ${probe.id} failed: ${(exc as Error).message}` })
      }
    }
    return out
  }

  /** Targets from the request, else every discoverable asset. */
  private async resolveTargets(request: EpochRequest): Promise<EpochTarget[]> {
    const { config, store } = this.deps
    const enabled = new Set(config.assets)
    const reqTargets = request.targets ?? []
    const kinds = reqTargets.length
      ? [...new Set(reqTargets.map((t) => t.kind))]
      : ([...enabled] as AssetKind[])
    const wantedNames = reqTargets
      .map((t) => t.name)
      .filter((n): n is string => Boolean(n) && n !== '*')
    const nameFilter = wantedNames.length ? new Set(wantedNames) : null
    const out: EpochTarget[] = []
    const ledger = await store.loadLedger()
    for (const kind of kinds) {
      if (!enabled.has(kind)) continue
      const adapter = this.deps.registry.get(kind)
      const root =
        kind === 'skill'
          ? config.skillDirs[0] || join(config.managedDir || store.path('assets'), 'skills')
          : config.managedDir || store.path('assets')
      const names = new Set<string>(ledger.entries.filter((e) => e.kind === kind).map((e) => e.name))
      for (const discovered of await adapter.discoverNames(root)) {
        names.add(discovered)
      }
      for (const name of [...names].sort()) {
        if (nameFilter && !nameFilter.has(name)) continue
        out.push({ kind, name })
      }
    }
    return out
  }

  /** Targets to snapshot: the requested ones plus every ledger-known asset. */
  private async allManagedTargets(requested: EpochTarget[]): Promise<EpochTarget[]> {
    const ledger = await this.deps.store.loadLedger()
    const seen = new Set<string>()
    const out: EpochTarget[] = []
    for (const t of [...requested, ...ledger.entries.map((e) => ({ kind: e.kind as AssetKind, name: e.name }))]) {
      const key = assetKey(t.kind, t.name)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(t)
    }
    return out
  }
}
