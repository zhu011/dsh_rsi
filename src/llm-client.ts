import type { Context } from '@deepseek-ai/cordis'
import type { ReasoningEffortId, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'

/**
 * Minimal chat wrapper over `ctx.llm.stream`: assembles text blocks and
 * returns the reply plus usage. Every evolution stage goes through here, so
 * an llm-replay provider or a `llm/stream` observer sees these calls too.
 */

export interface ChatRequest {
  provider: string
  model: string
  system?: string
  messages: { role: 'user' | 'assistant'; text: string }[]
  temperature?: number
  maxTokens?: number
  signal?: AbortSignal
}

export interface ChatReply {
  text: string
  inputTokens?: number
  outputTokens?: number
  finish: string
}

/** Resolved provider/model route for one evolution role. */
export interface LlmRoute {
  provider: string
  model: string
}

/**
 * Resolve the provider/model route for an evolution role from the plugin
 * config's fallback chains. When every configured provider is empty, fall
 * back to the harness's `agent-default-model` selection; when neither is
 * available, fail loud with an actionable message instead of letting an
 * empty provider reach `ctx.llm.stream` (which surfaces later as an opaque
 * `llm call finished with error`).
 */
export function resolveLlmRoute(
  ctx: Context,
  picks: ReadonlyArray<{ provider: string; model: string }>,
): LlmRoute {
  for (const pick of picks) {
    if (pick.provider) return { provider: pick.provider, model: pick.model }
  }
  const fallback = (ctx.get('agentDefaultModel') as
    | { currentSelection(): { provider: string; model: string } }
    | undefined)?.currentSelection()
  if (fallback && fallback.provider && fallback.model) {
    return { provider: fallback.provider, model: fallback.model }
  }
  throw new Error(
    'dsh-self-evolve: no LLM route — set proposer/judge/probeProvider+Model in the plugin config '
    + '(e.g. provider "deepseek-official", model "deepseek-v4-pro"), or configure agent-default-model',
  )
}

export class LlmClient {
  /**
   * @param reasoningEffort - optional per-request reasoning effort for every
   * evolution call (e.g. 'off' | 'low' | 'high' | 'max'). Empty = leave the
   * route's own default in place. Setting it explicitly avoids a reasoning-
   * heavy route default starving the reply inside a tight maxTokens budget
   * (the symptom is an empty text with a `max-tokens` finish).
   */
  constructor(
    private readonly ctx: Context,
    private readonly reasoningEffort = '',
  ) {}

  async chat(req: ChatRequest): Promise<ChatReply> {
    const chunks: StreamChunk[] = []
    const text: string[] = []
    let usage: { input?: number; output?: number } = {}
    let finish = 'unknown'
    let failureDetail = ''
    for await (const chunk of this.ctx.llm.stream({
      provider: req.provider,
      model: req.model,
      ...(this.reasoningEffort
        ? { reasoningEffort: this.reasoningEffort as ReasoningEffortId }
        : {}),
      ...(req.system !== undefined ? { system: req.system } : {}),
      messages: req.messages.map(
        (m) =>
          ({
            role: m.role,
            content: [{ type: 'text' as const, text: m.text }],
          }) as RequestMessage,
      ),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
    })) {
      chunks.push(chunk)
      if (chunk.type === 'text-delta') text.push(chunk.text)
      else if (chunk.type === 'usage') {
        usage = { input: chunk.usage.inputTokens, output: chunk.usage.outputTokens }
      } else if (chunk.type === 'finish') {
        finish = chunk.reason.kind
        if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
          failureDetail = ` (${chunk.reason.failure.code}: ${chunk.reason.failure.message})`
        }
      }
    }
    if (finish === 'error' || finish === 'aborted') {
      throw new Error(`llm call finished with ${finish}${failureDetail}`)
    }
    return { text: text.join(''), inputTokens: usage.input, outputTokens: usage.output, finish }
  }
}
