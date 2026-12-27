import type { AssetKind } from './config'
import type { ProbeCase, Receipt, Store } from './store'

/**
 * Probe stage — the Lab of the RSIComposer split. A probe is ONE measurement
 * of behavior under a candidate, paired with the same measurement under the
 * current (base) asset. No scores leave this module: it records outputs and
 * lets the judge compare. Receipts make the epoch resumable and auditable.
 */

export interface ProbeRun {
  caseId: string
  task: string
  baseOutput: string
  candidateOutput: string
  changed: boolean
}

export interface ProbeResult {
  runs: ProbeRun[]
  error: string
}

export interface ProbeEnv {
  /**
   * Behavioral probe: answer `task` with `assetContent` injected as system
   * instructions. Returns the assistant's full answer text.
   */
  runBehavioral(task: string, assetContent: string, signal?: AbortSignal): Promise<string>
  /**
   * Deterministic replay for tool assets: execute the given tool calls
   * against the tool `toolName` — the currently registered version when
   * `useCandidate` is false, a temporary candidate registration otherwise.
   * Returns rendered outputs, one entry per call.
   */
  runToolReplay(
    toolName: string,
    calls: { tool: string; arguments: Record<string, unknown> }[],
    useCandidate: boolean,
  ): Promise<string[]>
}

export async function runProbes(
  kind: AssetKind,
  name: string,
  cases: ProbeCase[],
  base: { content: string; tree: Record<string, string> },
  candidate: { content: string; tree: Record<string, string> },
  env: ProbeEnv,
  store: Store,
  epoch: string,
  candidateId: string,
  probeCfg: { provider: string; model: string },
  dry: boolean,
  /** Precomputed base outputs (shared base evidence), keyed by case id. */
  baseCache?: Map<string, string>,
): Promise<ProbeResult> {
  const runs: ProbeRun[] = []
  const error: string[] = []
  const relevant = cases.filter((c) => c.kind === kind)
  if (relevant.length === 0) {
    error.push(`no probe cases of kind ${kind} — add one with evolve_add_probe`)
  }
  for (const probe of relevant) {
    try {
      if (kind === 'tool' && probe.toolCalls?.length) {
        const baseOut = await env.runToolReplay(name, probe.toolCalls, false)
        const candOut = await env.runToolReplay(name, probe.toolCalls, true)
        runs.push({
          caseId: probe.id,
          task: probe.task,
          baseOutput: baseOut.join('\n---\n'),
          candidateOutput: candOut.join('\n---\n'),
          changed: baseOut.join('\n') !== candOut.join('\n'),
        })
      } else {
        let baseText = baseCache?.get(probe.id)
        if (baseText === undefined) {
          baseText = await env.runBehavioral(probe.task, base.content)
        }
        const candidateText = await env.runBehavioral(probe.task, candidate.content)
        runs.push({
          caseId: probe.id,
          task: probe.task,
          baseOutput: baseText,
          candidateOutput: candidateText,
          changed: baseText !== candidateText,
        })
      }
    } catch (exc) {
      error.push(`${probe.id}: ${(exc as Error).message}`)
    }
  }
  const receipt: Receipt = {
    id: `probe-${candidateId}`,
    epoch,
    step: 'probe',
    at: new Date().toISOString(),
    kind,
    name,
    candidate: candidateId,
    outcome: runs.length ? 'complete' : 'failed',
    detail: JSON.stringify(
      {
        nCases: relevant.length,
        nRan: runs.length,
        errors: error,
        changed: runs.filter((r) => r.changed).length,
      },
      null,
      2,
    ),
    cost: { provider: probeCfg.provider, model: probeCfg.model },
    dry,
  }
  await store.writeReceipt(receipt)
  return { runs, error: error.join('; ') }
}
