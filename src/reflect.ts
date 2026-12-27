import type { AssetKind } from './config'
import type { LlmClient } from './llm-client'
import type { LibraryEntry, Receipt, Store } from './store'

/**
 * Reflect stage — Harness² `reflect_adoption` / experience distillation.
 * After an adoption, the full epoch record (what changed, how probes behaved,
 * why the judge chose it) is distilled into ONE transferable lesson with the
 * cue/lesson/evidence/confidence shape. The library feeds later proposals, so
 * the loop learns across epochs — the harness-level recursion.
 */

export interface EpochSummary {
  kind: AssetKind
  name: string
  goal: string
  diff: string
  judgeWhy: string
  probeSummary: string
}

export const DEFAULT_REFLECT_PROMPT = `You distilled one adopted improvement into ONE transferable lesson.

# WHAT WAS ADOPTED

{{summary}}

# YOUR REPLY FORMAT

<experience>
cue: <a short phrase describing WHEN this lesson applies>
lesson: <the transferable rule for future proposals, one sentence>
evidence: <the observed behavior that supports it>
confidence: low | medium | high
</experience>
`

const CUE_RE = /cue:\s*(.+)/i
const LESSON_RE = /lesson:\s*([\s\S]*?)\n(?:evidence:|$)/i
const EVIDENCE_RE = /evidence:\s*([\s\S]*?)\n(?:confidence:|$)/i
const CONFIDENCE_RE = /confidence:\s*(low|medium|high)/i

export async function distill(
  summary: EpochSummary,
  llm: LlmClient,
  store: Store,
  epoch: string,
  provider: string,
  model: string,
  template: string,
  dry: boolean,
  libraryMaxEntries: number,
): Promise<LibraryEntry | null> {
  const mission = (template || DEFAULT_REFLECT_PROMPT).replace('{{summary}}', [
    `Kind: ${summary.kind}; asset: ${summary.name}`,
    `Goal: ${summary.goal.slice(0, 500)}`,
    `Adopted diff: ${summary.diff.slice(0, 3000)}`,
    `Judge reasoning: ${summary.judgeWhy.slice(0, 1500)}`,
    `Probe evidence: ${summary.probeSummary.slice(0, 1500)}`,
  ].join('\n\n'))
  let entry: LibraryEntry | null = null
  let detail = ''
  try {
    const reply = await llm.chat({
      provider,
      model,
      system: 'Distill experience exactly in the requested format.',
      messages: [{ role: 'user', text: mission }],
      maxTokens: 2048,
    })
    const cue = CUE_RE.exec(reply.text)?.[1]?.trim() ?? ''
    const lesson = LESSON_RE.exec(reply.text)?.[1]?.trim() ?? ''
    const evidence = EVIDENCE_RE.exec(reply.text)?.[1]?.trim() ?? ''
    const confidence = CONFIDENCE_RE.exec(reply.text)?.[1]?.trim() ?? ''
    if (cue && lesson && evidence) {
      entry = {
        kind: summary.kind,
        cue,
        lesson,
        evidence,
        confidence,
        at: new Date().toISOString(),
      }
      await store.addLibraryEntry(summary.kind, entry, libraryMaxEntries)
      detail = 'stored'
    } else {
      detail = `distillation incomplete (cue=${Boolean(cue)}, lesson=${Boolean(lesson)}, evidence=${Boolean(evidence)})`
    }
  } catch (exc) {
    detail = `reflect failed: ${(exc as Error).message}`
  }
  const receipt: Receipt = {
    id: `reflect-${epoch}-${summary.kind}-${summary.name}`,
    epoch,
    step: 'reflect',
    at: new Date().toISOString(),
    kind: summary.kind,
    name: summary.name,
    outcome: entry ? 'stored' : 'skipped',
    detail,
    cost: { provider, model },
    dry,
  }
  await store.writeReceipt(receipt)
  return entry
}
