import type { AssetFile } from '../surface'

/**
 * KindAdapter — one evolvable asset class.
 *
 * The registry replaces the v1/v2 closed union of asset kinds with adapters:
 * each kind owns its file layout, name rules, validation, live roots,
 * runtime absorption and probe style. Built-ins migrate to adapters; file
 * classes are declared in config (`customAssets`) and instantiated at boot.
 */

export type ProbeStyle = 'agentLoop' | 'behavioral' | 'replay'

export interface KindAdapter {
  /** Kind id, unique within the registry. */
  readonly kind: string
  /** How candidates of this kind get measured. */
  readonly probeStyle: ProbeStyle

  /** Relative path of the primary content file for one asset. */
  primaryRel(name: string): string
  /** Asset names discoverable under a managed directory root. */
  discoverNames(root: string): Promise<string[]>
  /** Current asset state (files) from its live root, or null when absent. */
  readAsset(name: string, root: string): Promise<{ files: AssetFile[] } | null>
  /**
   * Guardrail validation of one proposal (schema + paths + leak critic).
   * Returns actionable error text, or null when valid.
   */
  validate(name: string, edits: Record<string, string>, probeTexts: string[]): string | null
  /**
   * Live absorption: write to the locations that take effect, and register
   * runtime state. Every disposer goes through `track` so rollback and
   * unload can undo it. Returns registration notes for the receipt.
   */
  absorb(
    name: string,
    tree: Record<string, string>,
    version: number,
    track: (disposer: () => void | Promise<void>) => void,
  ): Promise<string[]>
  /** Restore live files from a snapshot tree (rollback). */
  restoreFiles(name: string, tree: Record<string, string>): Promise<void>
  /** Remove live files for an asset created after the snapshot (rollback). */
  removeFiles(name: string): Promise<void>
  /** Primary content of a proposed/versioned tree. */
  contentOf(name: string, tree: Record<string, string>): string
  /** The managed directory this kind's copies live under. */
  managedRoot(config: { managedDir: string }): string
  /**
   * Optional temporary mounting of a candidate for agent-loop probes
   * (skill hot-registration, file live-write); returns the undo function.
   */
  mountCandidate?(name: string, tree: Record<string, string>): Promise<() => void | Promise<void>>
  /**
   * Optional preset-shaped mounting: registers a temporary agent preset for
   * the candidate and returns its id (passed to the probe subagent via
   * `agentPreset`) plus the undo function. Used by agent and preset-file.
   */
  mountAgentPreset?(
    name: string,
    tree: Record<string, string>,
  ): Promise<{ presetId: string; undo: () => Promise<void> } | null>
}
