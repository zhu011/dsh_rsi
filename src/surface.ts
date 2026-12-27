import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { load as loadYaml } from 'js-yaml'
import type { AssetKind, Config } from './config'

/**
 * The evolvable surface — mirror of Harness²'s `SurfaceSpec`: which files an
 * asset kind owns, how they are named, and what a proposal may change.
 *
 *   skill   SKILL.md files (frontmatter + markdown) under the managed dir or
 *           a user skill dir; absorbed by writing + `ctx.skills.register`.
 *   tool    declarative JSON tool definitions (name/description/parameters +
 *           a compose target); absorbed by dynamic `ctx.tools.register`.
 *   agent   agent preset JSON (id/name/description/persona/tool allowlist);
 *           absorbed by `ctx.agentPresets.register`.
 *   prompt  system-prompt sections and the loop's own stage prompts;
 *           absorbed by `ctx.systemPrompt.section` (or loaded by the loop).
 *
 * The edit contract is omitted-is-inherited: a proposal emits only the files
 * it changes; validation rejects anything off the surface with an actionable
 * message that is fed back verbatim for one retry.
 */

export interface AssetFile {
  /** Path relative to the asset root, e.g. `doc_review/SKILL.md`. */
  rel: string
  content: string
}

export interface Asset {
  kind: AssetKind
  /** Stable identity: skill/agent/prompt name or tool name. */
  name: string
  /** Where the adopted asset lives on disk (owned dir), or '' for memory-only. */
  root: string
  files: AssetFile[]
}

/** Result of reading the whole surface. */
export interface SurfaceState {
  assets: Record<string, Asset>
  /** rel -> content for the prompt asset's stage prompts (special-cased). */
}

export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const TOOL_NAME_RE = /^[a-z0-9_]+$/
export const AGENT_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const PROMPT_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export const MAX_ASSET_BYTES = 32_000
export const MAX_FILES_PER_ASSET = 8

export function nameRuleOf(kind: AssetKind): RegExp {
  switch (kind) {
    case 'skill':
      return SKILL_NAME_RE
    case 'tool':
      return TOOL_NAME_RE
    case 'agent':
      return AGENT_NAME_RE
    case 'prompt':
      return PROMPT_NAME_RE
    default:
      return SKILL_NAME_RE
  }
}

export function assetKey(kind: AssetKind, name: string): string {
  return `${kind}:${name}`
}

/**
 * SKILL.md frontmatter validation: `---`-fenced YAML with a kebab-case `name`
 * and a non-empty `description`; everything else is carried through.
 */
export function validateSkillMarkdown(content: string, nameHint = ''): string | null {
  const first = content.trimStart()
  if (!first.startsWith('---')) {
    return 'SKILL.md must start with a `---` frontmatter block'
  }
  const end = content.indexOf('\n---', 3)
  if (end < 0) return 'SKILL.md frontmatter is not closed with a `---` line'
  const fm = content.slice(3, end)
  const body = content.slice(end + 4).trim()
  if (!body) return 'SKILL.md body is empty — the instructions themselves are missing'
  const nameMatch = /^name:\s*(\S.*)$/m.exec(fm)
  if (!nameMatch) return 'SKILL.md frontmatter requires a `name:` field'
  const name = nameMatch[1]!.trim()
  if (!SKILL_NAME_RE.test(name)) {
    return `skill name ${JSON.stringify(name)} must match /^[a-z0-9]+(?:-[a-z0-9]+)*$/`
  }
  if (nameHint && name !== nameHint) {
    return `frontmatter name ${JSON.stringify(name)} does not match the asset name ${JSON.stringify(nameHint)}`
  }
  const descMatch = /^description:\s*(\S.*)$/m.exec(fm)
  if (!descMatch || !descMatch[1]!.trim()) {
    return 'SKILL.md frontmatter requires a non-empty `description:` field'
  }
  return null
}

/** Parsed SKILL.md parts, shared by absorb and the agent-loop probe. */
export interface SkillParts {
  description: string
  body: string
}

/** Split SKILL.md into frontmatter description and instruction body. */
export function parseSkillParts(content: string): SkillParts | null {
  const first = content.trimStart()
  if (!first.startsWith('---')) return null
  const closing = content.indexOf('\n---', 3)
  if (closing < 0) return null
  const fm = content.slice(3, closing)
  const body = content.slice(closing + 4).trim()
  const descMatch = /^description:\s*(\S.*)$/m.exec(fm)
  return { description: (descMatch?.[1] ?? '').trim(), body }
}

export interface ToolAsset {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** Declarative implementation: compose one call to another registered tool. */
  compose: {
    target: string
    /** Map candidate args to the target's args; `$arg.<name>` references. */
    args: Record<string, unknown>
  }
}

const TOOL_KEYS = new Set(['name', 'description', 'parameters', 'compose'])

export function validateToolJson(content: string, nameHint = ''): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch (exc) {
    return `tool definition is not valid JSON: ${(exc as Error).message}`
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return 'tool definition must be a JSON object'
  }
  const t = parsed as Record<string, unknown>
  const extra = Object.keys(t).filter((k) => !TOOL_KEYS.has(k))
  if (extra.length) {
    return `tool definition has unknown keys: ${extra.join(', ')} (allowed: ${[...TOOL_KEYS].join(', ')}) — executable code is never part of the surface`
  }
  if (typeof t.name !== 'string' || !TOOL_NAME_RE.test(t.name)) {
    return `tool name must match /^[a-z0-9_]+$/`
  }
  if (nameHint && t.name !== nameHint) {
    return `tool name ${JSON.stringify(t.name)} does not match the asset name ${JSON.stringify(nameHint)}`
  }
  if (typeof t.description !== 'string' || t.description.trim().length < 8) {
    return 'tool description must be a non-trivial string (>= 8 chars)'
  }
  if (typeof t.parameters !== 'object' || t.parameters === null || Array.isArray(t.parameters)) {
    return 'tool parameters must be an object of { name: schema } entries'
  }
  for (const [key, spec] of Object.entries(t.parameters)) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
      return `tool parameter name ${JSON.stringify(key)} is invalid`
    }
    if (!spec || typeof spec !== 'object' || typeof (spec as Record<string, unknown>).type !== 'string') {
      return `tool parameter ${JSON.stringify(key)} must be a schema with a string 'type'`
    }
  }
  if (!t.compose || typeof t.compose !== 'object') {
    return 'tool definition requires a compose block: { target: string, args: {...} }'
  }
  const compose = t.compose as Record<string, unknown>
  if (typeof compose.target !== 'string' || !compose.target.trim()) {
    return 'compose.target must be the name of a registered tool'
  }
  if (compose.target === 'run_code') return 'compose.target may not be run_code'
  if (!compose.args || typeof compose.args !== 'object' || Array.isArray(compose.args)) {
    return 'compose.args must be an object mapping target parameter names to $arg.<name> references or literals'
  }
  for (const value of Object.values(compose.args)) {
    if (typeof value === 'string' && value.includes('$arg.')) {
      const residue = value.replace(/\$arg\.[a-zA-Z_][a-zA-Z0-9_]*/g, '')
      if (residue.includes('$arg.')) {
        return `compose.args reference ${JSON.stringify(value)} is malformed (every $arg. must name a parameter)`
      }
    }
  }
  return null
}

export interface AgentAsset {
  id: string
  name: string
  description: string
  /** Persona text mounted as the preset's system prompt prefix. */
  persona: string
  /** Tool names this agent keeps; must exist at absorb time or they drop. */
  tools: string[]
  /**
   * Full declarative preset rows (the evolved "mode" surface). When present
   * they replace the persona-generated row; every row name must be in the
   * configured allowlist.
   */
  plugins?: PresetRow[]
}

/** One declarative cordis row inside an evolved mode. No code may hide here. */
export interface PresetRow {
  id?: string
  name: string
  config?: Record<string, unknown>
  group?: true
  disabled?: boolean
  isolate?: Record<string, unknown>
}

/** entryListProblem-style structural check plus the package allowlist. */
export function validatePresetRows(rows: unknown, allowlist: string[]): string | null {
  if (!Array.isArray(rows)) return 'plugins must be an array of preset rows'
  const walk = (list: unknown[], at: string): string | null => {
    for (const [index, row] of list.entries()) {
      const label = at ? `${at} row ${index + 1}` : `plugins row ${index + 1}`
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        return `${label} is not a preset row (expected an object with "name")`
      }
      const r = row as Record<string, unknown>
      const extra = Object.keys(r).filter((k) => !['id', 'name', 'config', 'group', 'disabled', 'isolate'].includes(k))
      if (extra.length) return `${label} has unknown keys: ${extra.join(', ')}`
      if (typeof r.name !== 'string' || !r.name.trim()) return `${label} names no package (a "name" string is required)`
      if (r.id !== undefined && typeof r.id !== 'string') return `${label} id must be a string`
      if (r.group === true) {
        // group rows carry their nested rows in `config` as an array
        if (r.isolate !== undefined && (typeof r.isolate !== 'object' || r.isolate === null || Array.isArray(r.isolate))) {
          return `${label} isolate must be an object`
        }
        const nested = walk(Array.isArray(r.config) ? r.config : [], label)
        if (nested) return nested
        continue
      }
      if (r.group !== undefined && r.group !== true) return `${label} group must be true when present`
      if (r.config !== undefined && (typeof r.config !== 'object' || r.config === null || Array.isArray(r.config))) {
        return `${label} config must be an object`
      }
      if (r.disabled !== undefined && typeof r.disabled !== 'boolean') return `${label} disabled must be a boolean`
      if (!allowlist.includes(r.name)) {
        return `${label} names package ${JSON.stringify(r.name)}, which is not in presetRowAllowlist — no code may hide in an evolved mode`
      }
    }
    return null
  }
  return walk(rows, '')
}

/**
 * Preset-file validation for `agent.cordis.yml` (the rc.6 user-root preset
 * format). Structure rules mirror what `dsh-agent-presets` enforces at mount:
 * one optional top-level identity row (the persona), every other row inside a
 * group carrying an `isolate` realm, and every package name in the allowlist.
 */
export function validatePresetCordisYml(text: string, allowlist: string[]): string | null {
  let rows: unknown
  try {
    rows = parseYamlText(text)
  } catch (exc) {
    return `agent.cordis.yml is not valid YAML: ${(exc as Error).message}`
  }
  const structural = validatePresetRows(rows, allowlist)
  if (structural) return structural
  const list = rows as PresetRow[]
  const topLevel = list.filter((r) => r.group !== true)
  if (topLevel.length > 1) {
    return `at most one top-level non-group row is allowed (the persona); every service row must sit inside a group with an isolate realm — got ${topLevel.length}`
  }
  if (topLevel.length === 1 && topLevel[0]!.name !== '@deepseek-ai/dsh-persona') {
    return `the only allowed top-level row is @deepseek-ai/dsh-persona; got ${JSON.stringify(topLevel[0]!.name)} — service rows must sit inside isolate groups`
  }
  for (const row of list) {
    if (row.group === true && !row.isolate) {
      return `group row ${JSON.stringify(row.id ?? row.name)} must carry an isolate realm (dsh-agent-presets rejects mounts without one)`
    }
  }
  return null
}

/** YAML parsing via js-yaml (bundled into the node half; not a runtime dep). */
function parseYamlText(text: string): unknown {
  return loadYaml(text)
}

export function validateAgentJson(content: string, nameHint = '', allowlist: string[] = []): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch (exc) {
    return `agent definition is not valid JSON: ${(exc as Error).message}`
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return 'agent definition must be a JSON object'
  }
  const a = parsed as Record<string, unknown>
  const extra = Object.keys(a).filter((k) => !['id', 'name', 'description', 'persona', 'tools', 'plugins'].includes(k))
  if (extra.length) return `agent definition has unknown keys: ${extra.join(', ')}`
  if (typeof a.id !== 'string' || !AGENT_NAME_RE.test(a.id)) {
    return `agent id must match /^[a-z0-9]+(?:-[a-z0-9]+)*$/`
  }
  if (nameHint && a.id !== nameHint) {
    return `agent id ${JSON.stringify(a.id)} does not match the asset name ${JSON.stringify(nameHint)}`
  }
  if (typeof a.name !== 'string' || !a.name.trim()) return 'agent name must be a non-empty string'
  if (typeof a.description !== 'string' || a.description.trim().length < 8) {
    return 'agent description must be a non-trivial string (>= 8 chars)'
  }
  if (typeof a.persona !== 'string' || a.persona.trim().length < 16) {
    return 'agent persona must be a system-prompt text of at least 16 chars'
  }
  if (!Array.isArray(a.tools) || a.tools.some((t) => typeof t !== 'string')) {
    return 'agent tools must be an array of tool names'
  }
  if (a.plugins !== undefined) {
    const problem = validatePresetRows(a.plugins, allowlist)
    if (problem) return problem
  }
  return null
}

/**
 * Guardrail: reject proposals that leak the probe material (RSIHub principle —
 * the evaluator and its inputs stay outside the mutable surface). A proposal
 * quoting a probe case verbatim is overfitting to that case, not learning a
 * reusable mechanism.
 */
export function findLeak(edits: Record<string, string>, probeTexts: string[]): string | null {
  for (const probe of probeTexts) {
    const normalized = probe.replace(/\s+/g, ' ')
    if (normalized.length < 40) continue
    const windows: string[] = []
    for (let i = 0; i + 40 <= normalized.length; i += 20) {
      windows.push(normalized.slice(i, i + 40))
    }
    for (const [rel, content] of Object.entries(edits)) {
      const hay = content.replace(/\s+/g, ' ')
      for (const w of windows.slice(0, 8)) {
        if (w.trim().length >= 40 && hay.includes(w)) {
          return `${rel} quotes probe material verbatim (leak); edits must describe reusable mechanism, not the probe case`
        }
      }
    }
  }
  return null
}

export const EVOLVED_PROMPT_ASSETS = [
  'evolve:propose',
  'evolve:judge',
  'evolve:compose',
  'evolve:reflect',
] as const

/** Whether a prompt asset name is one of the loop's own stage prompts. */
export function isLoopPrompt(name: string): boolean {
  return (EVOLVED_PROMPT_ASSETS as readonly string[]).includes(name)
}

/**
 * On-disk file base for a prompt asset. Asset names may contain `:` (the
 * loop's own stage prompts), which is illegal in Windows file names.
 */
export function promptFileBase(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_')
}

/** Canonical asset name for a prompt file base found on disk. */
export function promptNameOfFile(base: string): string {
  const map: Record<string, string> = {}
  for (const loop of EVOLVED_PROMPT_ASSETS) map[promptFileBase(loop)] = loop
  return map[base] ?? base
}
