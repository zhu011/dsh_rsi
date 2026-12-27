import { findLeak, MAX_ASSET_BYTES, MAX_FILES_PER_ASSET } from '../surface'

/**
 * Guards shared by every kind, applied before kind-specific schema checks:
 * path escapes, file count, size caps and the leak critic (proposals may not
 * quote probe material — the evaluator stays outside the mutable surface).
 */
export function commonGuard(
  edits: Record<string, string>,
  expectedRels: string[],
  probeTexts: string[],
): string | null {
  const total = Object.values(edits).reduce((n, c) => n + c.length, 0)
  if (total === 0) return 'the proposal is empty — it changed nothing'
  const rels = Object.keys(edits)
  if (rels.length > MAX_FILES_PER_ASSET) {
    return `a proposal may touch at most ${MAX_FILES_PER_ASSET} files, got ${rels.length}`
  }
  for (const rel of rels) {
    if (!rel || rel.includes('..') || rel.startsWith('/') || rel.includes('\\')) {
      return `file path ${JSON.stringify(rel)} escapes the asset`
    }
  }
  for (const [rel, content] of Object.entries(edits)) {
    if (Buffer.byteLength(content, 'utf8') > MAX_ASSET_BYTES) {
      return `${rel} is ${Buffer.byteLength(content, 'utf8')} bytes; the cap is ${MAX_ASSET_BYTES}`
    }
  }
  for (const expected of expectedRels) {
    if (!rels.includes(expected)) {
      return `the proposal must edit ${JSON.stringify(expected)}; got ${rels.join(', ') || 'nothing'}`
    }
  }
  const leak = findLeak(edits, probeTexts)
  if (leak) return leak
  return null
}
