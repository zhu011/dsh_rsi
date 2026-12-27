import Schema from '@deepseek-ai/schemastery'

/** Built-in asset kinds. */
export const BUILTIN_KINDS = ['skill', 'tool', 'agent', 'prompt'] as const
/**
 * Asset kind identity. Stringly-typed: built-in kinds plus any id declared
 * in `customAssets` — the evolvable surface is open, adapters close over it.
 */
export type AssetKind = string

/** Automatic-evolution policy: triggers, budgets and absorption behavior. */
export interface AutoEvolveConfig {
  /** Master switch for automatic epochs (manual evolve_* tools always work). */
  enabled: boolean
  /**
   * Tool failures (isError results) of one evolved tool asset recorded before
   * an automatic epoch targets it. Each failed call also seeds a probe case
   * from its real arguments, so the epoch has evidence to work with.
   */
  errorThreshold: number
  /**
   * Scheduled epoch interval in minutes; 0 disables the timer. Each tick
   * evolves the asset with the most recorded failures, else the least
   * recently adopted one.
   */
  intervalMinutes: number
  /** Per-asset cooldown between automatic epochs. */
  cooldownMinutes: number
  /** Automatic epochs adopt judge-approved winners ('auto') or stay dry ('never'). */
  absorb: 'auto' | 'never'
  /** Budgets: automatic epochs per session and per calendar day. */
  maxEpochsPerSession: number
  maxEpochsPerDay: number
}

/** A user-root agent preset (rc.6 `~/.dsh/.agent-presets/<id>`) to evolve. */
export interface PresetFileSpec {
  /** Preset id; must be kebab-case and must not shadow a shipped preset. */
  id: string
  /** Human label for logs and receipts. */
  label: string
}

/** A config-declared file-class evolution target (AGENTS.md, memory, …). */
export interface CustomAssetSpec {
  /** Kind id; must be kebab-case. Enable it by adding it to `assets`. */
  id: string
  /** Human label for logs and receipts. */
  label: string
  /** Path of this asset's single file, relative to managedDir. */
  file: string
  /**
   * The live location the file takes effect from (absolute or `~`-expanded).
   * Absorption writes here; rollback restores or removes it.
   */
  liveFile: string
  /** How the absorbed content takes effect. */
  runtime: 'file' | 'systemPrompt'
  /** How candidates get measured. */
  probe: 'behavioral' | 'agentLoop'
}

/** Probe execution policy: how candidate behavior gets measured. */
export interface ProbeConfig {
  /** Real agent-loop probes (Harness²-style rollouts) for skill/agent assets. */
  agentLoop: {
    /** Use the DSH agent loop instead of single-shot behavioral probes. */
    enabled: boolean
    /** In-process subagent provider (`spawn` shares runtime registrations). */
    provider: string
    /** Working directory for probe runs; '' = managedDir/probe-work. */
    cwd: string
    /** Per-probe timeout; exceeding it aborts and records a failure. */
    timeoutMs: number
  }
}

export interface Config {
  /**
   * Root of all plugin state: receipts, versions, library, snapshots.
   * Defaults to `<dsh home>/self-evolve` (`~/.dsh/self-evolve`, or `$DSH_HOME`).
   * An empty string selects the default.
   */
  stateDir: string
  /**
   * Directory holding the assets this plugin OWNS (candidate + adopted copies,
   * probe cases, tool definitions). The plugin only writes under this root.
   * Defaults to `<stateDir>/assets`.
   */
  managedDir: string
  /**
   * Skill directories the evolution loop may edit. Entries are absolute paths.
   * The first entry is where new skills are created. Keep this inside the
   * workspace or `~/.agents/skills`; never point it at the DSH install.
   */
  skillDirs: string[]
  /** Which asset kinds this deployment evolves (built-ins + customAssets ids). */
  assets: AssetKind[]
  /** Config-declared file-class evolution targets. */
  customAssets: CustomAssetSpec[]
  /** User-root agent presets (rc.6 `.agent-presets` directory) to evolve. */
  presetFiles: PresetFileSpec[]
  /**
   * Package allowlist for evolved agent-preset (mode) rows. The default only
   * permits the persona package; extending it explicitly authorizes those
   * packages as evolvable surface.
   */
  presetRowAllowlist: string[]
  /** LLM routing for the proposer (mutate), judge (evaluate) and prober (rollout). */
  proposerProvider: string
  proposerModel: string
  judgeProvider: string
  judgeModel: string
  probeProvider: string
  probeModel: string
  /**
   * Optional reasoning effort for every evolution LLM call (proposer, judge,
   * probe, compose, reflect): `off` | `low` | `high` | `max`, depending on
   * the route. Empty = leave the route's default. Set `off` when the route
   * defaults to a high effort and replies come back empty inside the fixed
   * maxTokens budgets (the thinking budget otherwise consumes the reply).
   */
  reasoningEffort: string
  /**
   * RRSI-style regularization: max number of asset files one proposal may
   * edit, and max parallel candidates per epoch.
   */
  maxEditsPerProposal: number
  maxCandidates: number
  /** Reject proposals whose total diff is under this many characters (pruner). */
  minEditChars: number
  /** Absorb an adopted candidate automatically; otherwise require evolve_adopt. */
  autoAbsorb: boolean
  /** Run without writing any file (propose + judge only, receipts marked dry). */
  dryRun: boolean
  /** Cap on library entries per asset kind (oldest drop first). */
  libraryMaxEntries: number
  /** Automatic-evolution triggers and budgets. */
  autoEvolve: AutoEvolveConfig
  /** Probe execution policy. */
  probe: ProbeConfig
}

export const Config: Schema<Config> = Schema.object({
  stateDir: Schema.string().default(''),
  managedDir: Schema.string().default(''),
  skillDirs: Schema.array(Schema.string()).default([]),
  assets: Schema.array(Schema.string()).default(['skill', 'tool', 'agent', 'prompt']),
  customAssets: Schema.array(
    Schema.object({
      id: Schema.string().required(),
      label: Schema.string().default(''),
      file: Schema.string().required(),
      liveFile: Schema.string().required(),
      runtime: Schema.union(['file', 'systemPrompt']).default('file'),
      probe: Schema.union(['behavioral', 'agentLoop']).default('behavioral'),
    }),
  ).default([]),
  presetFiles: Schema.array(
    Schema.object({
      id: Schema.string().required(),
      label: Schema.string().default(''),
    }),
  ).default([]),
  presetRowAllowlist: Schema.array(Schema.string()).default(['@deepseek-ai/dsh-persona']),
  proposerProvider: Schema.string().default(''),
  proposerModel: Schema.string().default(''),
  judgeProvider: Schema.string().default(''),
  judgeModel: Schema.string().default(''),
  probeProvider: Schema.string().default(''),
  probeModel: Schema.string().default(''),
  reasoningEffort: Schema.string().default(''),
  maxEditsPerProposal: Schema.number().default(6),
  maxCandidates: Schema.number().default(2),
  minEditChars: Schema.number().default(20),
  autoAbsorb: Schema.boolean().default(false),
  dryRun: Schema.boolean().default(false),
  libraryMaxEntries: Schema.number().default(50),
  autoEvolve: Schema.object({
    enabled: Schema.boolean().default(true),
    errorThreshold: Schema.number().default(3),
    intervalMinutes: Schema.number().default(0),
    cooldownMinutes: Schema.number().default(30),
    absorb: Schema.union(['auto', 'never']).default('auto'),
    maxEpochsPerSession: Schema.number().default(3),
    maxEpochsPerDay: Schema.number().default(12),
  }).default({
    enabled: true,
    errorThreshold: 3,
    intervalMinutes: 0,
    cooldownMinutes: 30,
    absorb: 'auto' as const,
    maxEpochsPerSession: 3,
    maxEpochsPerDay: 12,
  }),
  probe: Schema.object({
    agentLoop: Schema.object({
      enabled: Schema.boolean().default(true),
      provider: Schema.string().default('spawn'),
      cwd: Schema.string().default(''),
      timeoutMs: Schema.number().default(300_000),
    }).default({
      enabled: true,
      provider: 'spawn',
      cwd: '',
      timeoutMs: 300_000,
    }),
  }).default({
    agentLoop: {
      enabled: true,
      provider: 'spawn',
      cwd: '',
      timeoutMs: 300_000,
    },
  }),
})
