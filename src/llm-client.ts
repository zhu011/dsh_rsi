import type { Context } from '@deepseek-ai/cordis'
import type { RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'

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

export class LlmClient {
  constructor(private readonly ctx: Context) {}

  async chat(req: ChatRequest): Promise<ChatReply> {
    const chunks: StreamChunk[] = []
    const text: string[] = []
    let usage: { input?: number; output?: number } = {}
    let finish = 'unknown'
    for await (const chunk of this.ctx.llm.stream({
      provider: req.provider,
      model: req.model,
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
      }
    }
    if (finish === 'error' || finish === 'aborted') {
      throw new Error(`llm call finished with ${finish}`)
    }
    return { text: text.join(''), inputTokens: usage.input, outputTokens: usage.output, finish }
  }
}
