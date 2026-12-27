import type { AssetKind } from './config'
import type { LlmClient } from './llm-client'
import { parseProposal } from './propose'
import type { Receipt, Store } from './store'

/**
 * Compose stage — Harness² `aggregate`/`compose_round` adapted: one LLM
 * composes THE final tree for an asset from the base and all valid
 * candidates, with a kept|revised|dropped decision chain where every decision
 * must cite evidence. The composed output passes the same guardrails as any
 * proposal; on failure the loop falls back to the mechanical merge.
 */

export interface ComposeCandidate {
  id: string
  dimension: 'INV' | 'DOM'
  plan: string
  tree: Record<string, string>
  /** Judge outcome for this candidate. */
  judged: 'candidate' | 'base' | 'tie'
  judgeWhy: string
  /** Probe behavior summary (changed cases, key outputs). */
  probeSummary: string
}

export interface ComposeInput {
  kind: AssetKind
  name: string
  baseTree: Record<string, string>
  candidates: ComposeCandidate[]
  goal: string
}

export interface ComposeResult {
  tree: Record<string, string>
  decisions: string
}

export const DEFAULT_COMPOSE_PROMPT = `You are composing THE final version of one agent-harness asset. What you emit is what gets ADOPTED: it runs on real tasks, and if judged good it enters the experience library where later epochs read it. Every rule that bound the candidate proposers binds you — you are the last gate, and merging an edit launders it.

# THE GOAL

{{goal}}

# THE ASSET

Kind {{kind}}, name {{name}}. Its current (base) content:

\`\`\`
{{base}}
\`\`\`

# THE CANDIDATES

{{candidates}}

# HOW TO WEIGH THE EVIDENCE

- A candidate the judge chose over the base has behavioral support; a candidate judged a tie or worse carries no win by itself, but its individual edits may still be salvageable when their probe behavior was not worse.
- Each candidate has ONE probe rollout per case, so a single good or bad outcome is weak evidence either way. An edit earns its place when a specific probe moment shows the mechanism — 'this looks like good practice' is not evidence; name the moment.
- Judge the downside as heavily as the upside: an edit that helps one case and risks breaking another is a bad edit.
- Agreement between the INV and DOM candidates is support, not independent proof; contradiction is a reason to inspect the evidence, not to vote.

# YOUR JOB

Compose ONE final asset. All of these are valid:
- MERGE across candidates — the expected outcome when an INV edit and a DOM edit each earn their place. Resolve the overlaps rather than concatenating.
- ADOPT ONE WHOLESALE if a single candidate is simply the best state.
- KEEP_BASE — emit the base file unchanged if no edit is defensible.

You may emit between 1 and {{maxEdits}} <edit> blocks. Each edit replaces the whole file — emit the COMPLETE new content, not a diff.

The \`file\` attribute is a bare relative path with NO kind prefix and NO colon. For this asset it must be exactly:

{{promptRel}}

Write the file attribute as exactly that value — never "{{kind}}: {{promptRel}}", never with any prefix, colon, quotes, or spaces.

Do not quote the probe cases into the asset — write reusable mechanism.

# YOUR REPLY FORMAT

<plan>
Why the final asset is the way it is.
</plan>
<edit file="PATH">
COMPLETE new file content
</edit>

<notes>
kept|revised|dropped -> <which edit> -> <the probe moment or judge decision that decided it>
One line per decision. A decision without evidence attached is a decision the next reader cannot audit.
</notes>
`

const NOTES_RE = /<notes>([\s\S]*?)<\/notes>/i

export async function runCompose(
  input: ComposeInput,
  llm: LlmClient,
  store: Store,
  epoch: string,
  provider: string,
  model: string,
  template: string,
  dry: boolean,
  promptRel: string,
): Promise<ComposeResult | string> {
  const baseText =
    Object.entries(input.baseTree).find(([, v]) => v) !== undefined
      ? Object.values(input.baseTree)[0]?.slice(0, 16_000)
      : '(asset does not exist yet)'
  const candidates = input.candidates
    .map(
      (c) =>
        `### Candidate ${c.id} (${c.dimension})\nJudge: ${c.judged} — ${c.judgeWhy.slice(0, 400)}\nProbe: ${c.probeSummary.slice(0, 800)}\nPlan: ${c.plan.slice(0, 600)}\nEdits:\n${Object.entries(c.tree)
          .map(([rel, content]) => `\`\`\`\n// ${rel}\n${content.slice(0, 12_000)}\n\`\`\``)
          .join('\n')}`,
    )
    .join('\n\n')
  const mission = (template || DEFAULT_COMPOSE_PROMPT)
    .replaceAll('{{goal}}', input.goal.slice(0, 1000))
    .replaceAll('{{kind}}', input.kind)
    .replaceAll('{{name}}', input.name)
    .replaceAll('{{base}}', baseText ?? '')
    .replaceAll('{{candidates}}', candidates || '(none)')
    .replaceAll('{{maxEdits}}', String(Math.max(1, Object.keys(input.candidates[0]?.tree ?? {}).length)))
    .replaceAll('{{promptRel}}', promptRel)

  try {
    const reply = await llm.chat({
      provider,
      model,
      system: 'You are an expert agent-harness engineer composing the final asset. Emit exactly the structured reply the prompt asks for.',
      messages: [{ role: 'user', text: mission }],
      maxTokens: 8192,
    })
    const parsed = parseProposal(reply.text)
    const notes = NOTES_RE.exec(reply.text)?.[1]?.trim() ?? ''
    const receipt: Receipt = {
      id: `compose-${epoch}-${input.kind}-${input.name}`,
      epoch,
      step: 'propose',
      at: new Date().toISOString(),
      kind: input.kind,
      name: input.name,
      outcome: typeof parsed === 'string' ? 'rejected' : 'composed',
      detail: typeof parsed === 'string' ? parsed : `${notes}\n${parsed.plan.slice(0, 800)}`,
      edits: typeof parsed === 'string' ? undefined : parsed.edits,
      cost: { provider, model },
      dry,
    }
    await store.writeReceipt(receipt)
    if (typeof parsed === 'string') return parsed
    if (!notes.trim()) return 'no <notes> block in the compose reply — decisions are unauditable'
    return { tree: parsed.edits, decisions: notes }
  } catch (exc) {
    return `compose call failed: ${(exc as Error).message}`
  }
}
