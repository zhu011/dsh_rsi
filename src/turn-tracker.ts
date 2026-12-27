/**
 * TurnTracker — pure state machine over the `session/event` stream.
 *
 * Tracks, per session, which skills each turn invoked (via `tool/call` events
 * of the `skill` tool) and, on `turn/end` with `reason.kind === 'error'`,
 * emits one TurnFailure naming those skills. This is the failure signal that
 * lets the automatic-evolution layer target SKILL assets from real usage —
 * the v1 layer could only see tool failures.
 *
 * No I/O, no context: feed events, read failures. Unit-testable directly.
 */

export interface SessionEventLike {
  type: string
  turn?: number
  name?: string
  arguments?: string
  reason?: { kind?: string; error?: { message?: string } }
}

export interface TurnFailure {
  skillNames: string[]
  errorMessage: string
}

const MAX_SESSIONS = 64
const MAX_TURNS_PER_SESSION = 32

export class TurnTracker {
  /** sessionId -> turn number -> skill names used in that turn */
  private readonly sessions = new Map<string, Map<number, Set<string>>>()

  /** Feed one session event; returns a failure when a turn ends in error. */
  observe(sessionId: string, event: SessionEventLike): TurnFailure | null {
    if (event.type === 'turn/start' && typeof event.turn === 'number') {
      this.turns(sessionId).set(event.turn, new Set())
      return null
    }
    if (event.type === 'tool/call' && typeof event.turn === 'number' && event.name === 'skill') {
      const name = parseSkillName(event.arguments)
      if (name) this.turns(sessionId).get(event.turn)?.add(name)
      return null
    }
    if (event.type === 'turn/end' && typeof event.turn === 'number') {
      const used = this.turns(sessionId).get(event.turn) ?? new Set<string>()
      this.turns(sessionId).delete(event.turn)
      if (event.reason?.kind === 'error') {
        return {
          skillNames: [...used],
          errorMessage: event.reason.error?.message?.slice(0, 400) ?? 'turn failed',
        }
      }
    }
    return null
  }

  private turns(sessionId: string): Map<number, Set<string>> {
    let byTurn = this.sessions.get(sessionId)
    if (!byTurn) {
      // bound memory: drop the oldest session past the cap
      if (this.sessions.size >= MAX_SESSIONS) {
        const oldest = this.sessions.keys().next().value
        if (oldest !== undefined) this.sessions.delete(oldest)
      }
      byTurn = new Map()
      this.sessions.set(sessionId, byTurn)
    }
    // bound turns per session (long-lived sessions must not grow unbounded)
    if (byTurn.size >= MAX_TURNS_PER_SESSION) {
      const oldest = byTurn.keys().next().value
      if (oldest !== undefined) byTurn.delete(oldest)
    }
    return byTurn
  }
}

/** Extract the skill name from a `skill` tool call's raw arguments string. */
export function parseSkillName(argumentsRaw: string | undefined): string | null {
  if (!argumentsRaw) return null
  try {
    const parsed = JSON.parse(argumentsRaw) as { name?: unknown }
    return typeof parsed.name === 'string' && parsed.name ? parsed.name : null
  } catch {
    return null
  }
}
