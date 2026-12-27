/**
 * Declarative compose-tool factory, shared by absorb (permanent registration)
 * and the probe Lab (temporary candidate registration).
 *
 * A tool asset is pure data: name/description/parameters plus a compose block
 * mapping candidate args onto ONE call of another registered tool. No code is
 * ever part of the surface — the guardrail that keeps self-evolution safe.
 */

export interface ToolsRuntimeShape {
  execute(input: {
    calls: { type: 'tool-call'; id: string; name: string; arguments: string }[]
    signal?: AbortSignal
  }): Promise<{ results: { result?: { content: { type: string; text?: string }[] } }[] }>
  register(definition: unknown): () => void
}

export interface ToolAssetRaw {
  name: string
  description: string
  parameters: Record<string, unknown>
  compose: { target: string; args: Record<string, unknown> }
}

function resolveTemplate(template: unknown, args: Record<string, unknown>): unknown {
  if (typeof template === 'string') {
    if (template.startsWith('$arg.')) {
      const key = template.slice(5)
      if (!(key in args)) throw new Error(`compose: missing argument $${key}`)
      return args[key]
    }
    return template.replace(/\$arg\.[a-zA-Z_][a-zA-Z0-9_]*/g, (ref) => {
      const key = ref.slice(5)
      if (!(key in args)) throw new Error(`compose: missing argument $${key}`)
      return String(args[key])
    })
  }
  if (Array.isArray(template)) return template.map((item) => resolveTemplate(item, args))
  if (template && typeof template === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(template as Record<string, unknown>)) {
      out[key] = resolveTemplate(value, args)
    }
    return out
  }
  return template
}

/** A plain (defineTool-shaped) definition object; call tools.register on it. */
export function toolDefinitionFromRaw(raw: string, tools: ToolsRuntimeShape): unknown {
  const asset = JSON.parse(raw) as ToolAssetRaw
  const executeTools = tools
  return {
    name: asset.name,
    description: asset.description,
    parameters: asset.parameters,
    output: {
      schema: { type: 'json' },
      render: (_args: unknown, value: { target: string; outputs: string[] }) => [
        {
          type: 'text',
          text: `compose:${value.target} ->\n${value.outputs.map((o) => `- ${o}`).join('\n')}`,
        },
      ],
    },
    async execute(args: Record<string, unknown>, exec: { signal?: AbortSignal }) {
      const mapped: Record<string, unknown> = {}
      for (const [key, template] of Object.entries(asset.compose.args)) {
        mapped[key] = resolveTemplate(template, args)
      }
      const result = await executeTools.execute({
        calls: [
          {
            type: 'tool-call',
            id: `evolve-${asset.name}-${Math.random().toString(36).slice(2, 10)}`,
            name: asset.compose.target,
            arguments: JSON.stringify(mapped),
          },
        ],
        signal: exec?.signal,
      })
      const outputs: string[] = []
      for (const entry of result.results) {
        const text = (entry.result?.content ?? [])
          .filter((b) => b.type === 'text')
          .map((b) => b.text ?? '')
          .join('')
        outputs.push(text || '(empty)')
      }
      return { target: asset.compose.target, outputs }
    },
  }
}
