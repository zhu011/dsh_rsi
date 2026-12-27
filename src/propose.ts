import type { AssetKind } from './config'
import type { LlmClient } from './llm-client'
import type { Receipt, Store } from './store'

/**
 * Propose stage — Harness² `propose` adapted to DSH assets.
 *
 * One proposal = one candidate edit of one asset, sampled on one of two
 * dimensions (INV: how the agent works; DOM: what domain knowledge it needs).
 * Every edit must trace to evidence; the reply is structured so the parser
 * can reject malformed output with an actionable message for the single
 * retry the loop grants.
 */

export const PROPOSE_DIMENSIONS = ['INV', 'DOM'] as const
export type ProposeDimension = (typeof PROPOSE_DIMENSIONS)[number]

export interface ProposedEdit {
  rel: string
  content: string
}

export interface Proposal {
  kind: AssetKind
  name: string
  dimension: ProposeDimension
  plan: string
  edits: Record<string, string>
}

const EDIT_BLOCK_RE = /<edit file="([^"]+)">([\s\S]*?)<\/edit>/g

export function parseProposal(text: string): { plan: string; edits: Record<string, string> } | string {
  const planMatch = /<plan>([\s\S]*?)<\/plan>/.exec(text)
  if (!planMatch || !planMatch[1]!.trim()) {
    return 'the reply has no <plan>…</plan> block'
  }
  const edits: Record<string, string> = {}
  for (const match of text.matchAll(EDIT_BLOCK_RE)) {
    const rel = match[1]!
    edits[rel] = match[2]!.replace(/^\n/, '').replace(/\n$/, '') + '\n'
  }
  if (Object.keys(edits).length === 0) {
    return 'the reply has no <edit file="…">…</edit> block'
  }
  return { plan: planMatch[1]!.trim(), edits }
}

export interface ProposeInput {
  goal: string
  kind: AssetKind
  name: string
  dimension: ProposeDimension
  index: number
  count: number
  current: string
  /** Evidence from earlier probes: base rollouts, prior candidates, receipts. */
  evidence: string
  /** Experience library entries for this kind. */
  library: string
  maxEdits: number
  probeHint: string
}

export const DEFAULT_PROPOSE_PROMPT = `You are adapting ONE asset of an autonomous agent's harness, as candidate {{index}} of {{count}} on the {{dim}} dimension.

# THE GOAL

{{goal}}

# WHAT YOU MAY EDIT

One asset: kind {{kind}}, name {{name}}. Its current content:

\`\`\`
{{current}}
\`\`\`

You may emit between 1 and {{maxEdits}} <edit> blocks. Each edit replaces the whole file — emit the COMPLETE new content, not a diff.

The \`file\` attribute is a bare relative path with NO kind prefix and NO colon. The exact allowed values, by kind:
- skill  -> {{name}}/SKILL.md
- tool   -> {{name}}.json
- agent  -> {{name}}/agent.json
- prompt -> {{name}}.md

You are editing kind "{{kind}}", so the file attribute must be the value shown on that kind's line only. For a skill, write the file attribute as exactly {{name}}/SKILL.md — never "skill: {{name}}/SKILL.md", never "skill/{{name}}/SKILL.md", and never with any extra prefix, colon, quotes, or spaces.

# THE EVIDENCE

{{evidence}}

# EXPERIENCE LIBRARY

{{library}}

# HOW TO DECIDE WHAT TO CHANGE

Every edit must trace to a moment in the evidence. For each one ask: which run did what, and would this text have changed it? If you cannot name the moment, the edit is speculation. Prefer, in order:
1. a DIVERGENCE — runs disagreed, so the agent can already do it and just needs telling;
2. a repeated concrete failure — the same error or omission in every run;
3. a risk visible in the evidence but not yet realised.
Do not fix what the runs already got right, and do not restate what the asset already says clearly. Do not hedge toward an average — commit to the single most defensible version; a later stage compares and merges.

Hard rules:
- Do not quote the probe cases or their expected outputs into the asset — that leaks the evaluation and overfits. Write reusable mechanism.
- {{dim}} dimension: {{dimHint}}
- Keep the asset format valid exactly as it currently is.

# YOUR REPLY FORMAT

<plan>
Your reasoning: which evidence moment each edit answers.
</plan>
<edit file="PATH">
COMPLETE new file content
</edit>
`

export const DIM_HINTS: Record<ProposeDimension, string> = {
  INV: 'edit how the agent WORKS — process, checking steps, stopping conditions, self-correction',
  DOM: 'edit what the agent KNOWS — domain facts, formats, pitfalls, heuristics for this work',
}

export function renderPrompt(template: string, vars: Record<string, string>): string {
  let out = template
  for (const [key, value] of Object.entries(vars)) {
    out = out.replaceAll(`{{${key}}}`, value)
  }
  return out
}

export class Proposer {
  constructor(
    private readonly llm: LlmClient,
    private readonly store: Store,
    private readonly provider: string,
    private readonly model: string,
    /** Evolvable stage prompt; falls back to DEFAULT_PROPOSE_PROMPT. */
    private readonly template: string,
  ) {}

  async propose(input: ProposeInput, epoch: string, dry: boolean): Promise<Proposal> {
    const mission = renderPrompt(this.template || DEFAULT_PROPOSE_PROMPT, {
      goal: input.goal,
      kind: input.kind,
      name: input.name,
      dim: input.dimension,
      dimHint: DIM_HINTS[input.dimension],
      index: String(input.index),
      count: String(input.count),
      current: input.current.slice(0, 24_000) || '(asset does not exist yet — this proposal creates it)',
      evidence: input.evidence || '(no probe evidence yet — base behavior not measured)',
      library: input.library || '(empty)',
      maxEdits: String(input.maxEdits),
      probeHint: input.probeHint,
    })
    const reply = await this.llm.chat({
      provider: this.provider,
      model: this.model,
      system: 'You are an expert agent-harness engineer. Emit exactly the structured reply the prompt asks for.',
      messages: [{ role: 'user', text: mission }],
      maxTokens: 8192,
    })
    const parsed = parseProposal(reply.text)
    const receipt: Receipt = {
      id: `propose-${epoch}-${input.kind}-${input.name}-${input.dimension}${input.index}`,
      epoch,
      step: 'propose',
      at: new Date().toISOString(),
      kind: input.kind,
      name: input.name,
      outcome: typeof parsed === 'string' ? 'rejected' : 'parsed',
      detail: typeof parsed === 'string' ? parsed : parsed.plan.slice(0, 2000),
      edits: typeof parsed === 'string' ? undefined : parsed.edits,
      cost: { provider: this.provider, model: this.model, usage: { inputTokens: reply.inputTokens ?? 0, outputTokens: reply.outputTokens ?? 0 } },
      dry,
    }
    await this.store.writeReceipt(receipt)
    if (typeof parsed === 'string') {
      throw new ProposeError(parsed)
    }
    return {
      kind: input.kind,
      name: input.name,
      dimension: input.dimension,
      plan: parsed.plan,
      edits: parsed.edits,
    }
  }
}

export class ProposeError extends Error {}
