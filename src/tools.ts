import type { Context } from '@deepseek-ai/cordis'
import type { AssetKind } from './config'
import type { SelfEvolveService } from './service'

/**
 * Model-facing tools. Each is a thin caller on the evolution service, so the
 * agent (or a user message) can drive the loop in-session:
 *
 *   evolve_status    what exists, what was adopted, what the loop learned
 *   evolve_epoch     run one full Propose-Probe-Compose epoch
 *   evolve_propose   dry-run: propose + judge without writing anything
 *   evolve_rollback  restore a pre-epoch snapshot (Lifeline)
 *   evolve_add_probe grow the probe set (the evaluation side)
 */

const BUILTIN_HINT = 'skill | tool | agent | prompt | <customAssets id>'

/** Render any result as pretty-printed JSON text. */
const jsonOutput = {
  schema: { type: 'string' },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
} as const

function asKind(value: unknown): AssetKind | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export async function registerEvolveTools(ctx: Context, service: SelfEvolveService): Promise<void> {
  const { defineTool } = await import('@deepseek-ai/dsh-tools')
  const tools = ctx.get('tools') as { register: (definition: unknown) => () => void } | null
  if (!tools) return

  tools.register(
    defineTool({
      name: 'evolve_status',
      description:
        'Report the self-evolution state: adopted asset versions, snapshots, probe cases and recent receipts of the dsh-self-evolve plugin.',
      parameters: {},
      output: jsonOutput,
      async execute() {
        return JSON.stringify(await service.status(), null, 2)
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'evolve_epoch',
      description:
        'Run one self-evolution epoch: snapshot current assets, propose candidate edits (INV + DOM dimensions), probe them against probe cases, let an independent judge pick the winner, absorb the adopted version and distill one experience-library lesson. Pass kind and/or name to narrow the target, otherwise every enabled asset kind is evolved.',
      parameters: {
        goal: {
          type: 'string',
          required: true,
          description: 'What to improve and why — the goal every proposal is judged against.',
        },
        kind: {
          type: 'string',
          description: `Optional asset kind (${BUILTIN_HINT}).`,
        },
        name: {
          type: 'string',
          description: 'Optional asset name; omit to evolve every asset of the kind.',
        },
        probe_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional probe case ids to restrict the evaluation to.',
        },
        dry_run: {
          type: 'boolean',
          description:
            'True = propose and judge only, absorb nothing. Defaults to the plugin dryRun config.',
        },
      },
      output: jsonOutput,
      async execute(args) {
        const kind = asKind(args.kind)
        const name = asString(args.name)
        const probeIds = Array.isArray(args.probe_ids)
          ? (args.probe_ids.filter((x): x is string => typeof x === 'string'))
          : undefined
        return JSON.stringify(
          await service.evolve({
            goal: asString(args.goal),
            targets: kind ? [{ kind, name }] : undefined,
            probeIds,
            dry: typeof args.dry_run === 'boolean' ? args.dry_run : undefined,
          }),
          null,
          2,
        )
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'evolve_propose',
      description:
        'Dry-run the evolution loop: write nothing — produce candidate proposals, probe them and judge them, so a human or the agent can inspect what WOULD change before committing an epoch.',
      parameters: {
        goal: {
          type: 'string',
          required: true,
          description: 'What to improve and why.',
        },
        kind: {
          type: 'string',
          description: `Optional asset kind (${BUILTIN_HINT}).`,
        },
        name: {
          type: 'string',
          description: 'Optional asset name.',
        },
      },
      output: jsonOutput,
      async execute(args) {
        const kind = asKind(args.kind)
        return JSON.stringify(
          await service.proposeOnly({
            goal: asString(args.goal),
            targets: kind ? [{ kind, name: asString(args.name) }] : undefined,
          }),
          null,
          2,
        )
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'evolve_rollback',
      description:
        'Restore all assets to a pre-epoch snapshot (the Lifeline). Disposes runtime registrations, rewrites files and re-registers the snapshot versions.',
      parameters: {
        epoch: {
          type: 'string',
          required: true,
          description: 'Snapshot epoch id, from evolve_status snapshots.',
        },
      },
      output: jsonOutput,
      async execute(args) {
        return JSON.stringify(await service.rollback(asString(args.epoch)), null, 2)
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'evolve_add_probe',
      description:
        'Add a probe case to the evaluation set. For skill/agent/prompt kinds the case is a task the model answers with the asset injected; for tool kinds it is a deterministic input replay. A case should represent the WORK, not a score — keep graders out of the loop.',
      parameters: {
        kind: {
          type: 'string',
          required: true,
          description: `Asset kind the case evaluates (${BUILTIN_HINT}).`,
        },
        task: {
          type: 'string',
          required: true,
          description: 'The task text the probe presents. Describe the work; never the measurement.',
        },
        tool: {
          type: 'string',
          description: 'Tool kind only: the tool name to call (normally the asset name).',
        },
        tool_arguments: {
          type: 'json',
          description: 'Tool kind only: the arguments object to pass.',
        },
        id: {
          type: 'string',
          description: 'Optional stable id; defaults to a generated one.',
        },
      },
      output: jsonOutput,
      async execute(args) {
        const tool = asString(args.tool)
        return JSON.stringify(
          await service.addProbe({
            id: asString(args.id) || `probe-${Date.now().toString(36)}`,
            kind: asKind(args.kind) ?? 'skill',
            task: asString(args.task),
            ...(tool
              ? {
                  toolCalls: [
                    {
                      tool,
                      arguments:
                        (args.tool_arguments ?? {}) as Record<string, unknown>,
                    },
                  ],
                }
              : {}),
          }),
          null,
          2,
        )
      },
    }),
  )
}
