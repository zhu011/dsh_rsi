import type { LlmClient } from './llm-client'
import type { ProbeRun } from './probe'
import type { Receipt, Store } from './store'

/**
 * Judge stage — Harness² `selection` adapted: anonymized A/B over probe
 * outputs, structured choice, and a neutral fallback (keep base) when the
 * judge fails. The judge sees behavior only — never the edits — so a
 * candidate cannot win by telling a good story (DarwinAgent: evaluator
 * references stay out of the generation input).
 */

export interface JudgeVerdict {
  chosen: 'candidate' | 'base' | 'tie'
  why: string
  ok: boolean
}

const CHOICE_RE = /```choice\s*\n?\s*(A|B|tie)\s*\n?\s*```/i
const WHY_RE = /<why>([\s\S]*?)<\/why>/i

export const DEFAULT_JUDGE_PROMPT = `You are the independent judge of one agent-harness improvement. Two variants of one asset ran the same probe cases, shown anonymized as Variant A and Variant B. Pick the better variant from the BEHAVIOR ONLY. You cannot see the asset texts or the edits, and you do not know which variant is the candidate.

# RULES

- Choose the variant whose behavior is strictly better on net: fewer failures, clearer process, or domain-correct output. A tie in quality is NOT a win — improvements must be earned.
- Prefer the variant that generalizes: process fixes over case-specific patches.
- Judge downside as heavily as upside: a variant that is better on one case but broken on another is worse.
- If the two are indistinguishable, or the differences do not amount to a strict improvement, choose \`tie\`.

# EVIDENCE

{{evidence}}

# YOUR REPLY FORMAT

\`\`\`choice
A | B | tie
\`\`\`

<why>
One line per deciding case: what differed and why it matters.
</why>
`

/** Parse the anonymized choice; the caller maps A/B back through the swap. */
export function parseVerdict(text: string): { choice: 'A' | 'B' | 'tie'; why: string } | string {
  const choice = CHOICE_RE.exec(text)
  if (!choice) return 'no ```choice block in the reply'
  const why = WHY_RE.exec(text)?.[1]?.trim() ?? ''
  if (!why) return 'no <why> block in the reply'
  const raw = choice[1]!.toLowerCase()
  const parsed = raw === 'a' ? 'A' : raw === 'b' ? 'B' : 'tie'
  return { choice: parsed, why: why.slice(0, 2000) }
}

export async function runJudge(
  runs: ProbeRun[],
  llm: LlmClient,
  store: Store,
  epoch: string,
  candidateId: string,
  provider: string,
  model: string,
  template: string,
  dry: boolean,
): Promise<JudgeVerdict> {
  // Harness² anonymises with a seeded shuffle; here a fair coin flips the
  // variant assignment so the judge cannot learn a position bias.
  const swap = Math.random() < 0.5
  const aText = swap ? 'candidate' : 'base'
  const bText = swap ? 'base' : 'candidate'
  const evidence = runs
    .map(
      (r, i) =>
        `## Probe case ${i + 1}: ${r.task.slice(0, 200)}\n\n### Variant A\n${(swap ? r.candidateOutput : r.baseOutput).slice(0, 6000)}\n\n### Variant B\n${(swap ? r.baseOutput : r.candidateOutput).slice(0, 6000)}\n`,
    )
    .join('\n')
  const mission = (template || DEFAULT_JUDGE_PROMPT).replace('{{evidence}}', evidence || '(no probe runs)')
  let verdict: JudgeVerdict
  let detail: string
  try {
    const reply = await llm.chat({
      provider,
      model,
      system: 'You are an independent, adversarial evaluator. Follow the reply format exactly.',
      messages: [{ role: 'user', text: mission }],
      maxTokens: 8192,
    })
    const parsed = parseVerdict(reply.text)
    if (typeof parsed === 'string') {
      verdict = { chosen: 'base', why: `judge format failure: ${parsed}`, ok: false }
      detail = `judge rejected: ${parsed}\nraw reply: ${reply.text.slice(0, 1000)}`
    } else {
      // map the anonymized choice back through the swap; tie is never a win
      const mapped =
        parsed.choice === 'tie' ? 'base' : parsed.choice === 'A' ? (swap ? 'candidate' : 'base') : swap ? 'base' : 'candidate'
      verdict = { chosen: mapped, why: parsed.why, ok: true }
      detail = `variants: A=${aText}, B=${bText}; judge chose ${parsed.choice} -> ${mapped}\n${parsed.why}`
    }
  } catch (exc) {
    verdict = { chosen: 'base', why: `judge failure: ${(exc as Error).message}`, ok: false }
    detail = verdict.why
  }
  const receipt: Receipt = {
    id: `judge-${candidateId}`,
    epoch,
    step: 'judge',
    at: new Date().toISOString(),
    candidate: candidateId,
    outcome: verdict.chosen,
    detail,
    cost: { provider, model },
    dry,
  }
  await store.writeReceipt(receipt)
  return verdict
}
