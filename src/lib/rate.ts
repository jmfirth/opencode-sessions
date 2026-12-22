/**
 * Per-session rate limits, keyed by sending session.
 *
 * These bound how *fast* an agent can send, never how far a conversation may
 * go: a genuine exchange runs many turns and never approaches them, while two
 * agents thrashing hit them within seconds. Depth is deliberately unlimited —
 * the answer often arrives several turns in.
 *
 * sessions_start has its own budget. A started session is a whole new agent
 * spending tokens, and a chain of sessions each starting the next is exactly
 * the runaway these exist for (policy also refuses nested starts by default).
 *
 * Counters live in memory, so they reset when the plugin reloads or the
 * service restarts. That is fine for runaway protection.
 */
import type { OptionsSource } from "./types.ts"

export type RateKind = "send" | "broadcast" | "watch" | "start"

export interface Rate {
  readonly limit: number
  readonly minutes: number
}

export const RATES: Record<RateKind, Rate> = {
  send: { limit: 20, minutes: 5 },
  broadcast: { limit: 3, minutes: 2 },
  watch: { limit: 10, minutes: 5 },
  start: { limit: 5, minutes: 10 },
}

const buckets = new Map<string, number[]>()

/** Drops every recorded hit. Tests use this; the runtime never needs it. */
export function resetBuckets() {
  buckets.clear()
}

/**
 * Records one send, throwing when the sending session is over budget.
 *
 * `now` is injectable so tests can advance the window without real timers; it
 * defaults to the wall clock, which is what the tools use.
 */
export function rateLimit(ctx: OptionsSource, kind: RateKind, sessionID: string, now: number = Date.now()) {
  const rates = (ctx.options?.rates ?? {}) as Record<string, Partial<Rate> | undefined>
  const configured = rates[kind] ?? {}
  const limit = Number.isFinite(configured.limit)
    ? Math.max(1, Math.floor(configured.limit as number))
    : RATES[kind].limit
  const minutes = Number.isFinite(configured.minutes)
    ? Math.max(1, Math.floor(configured.minutes as number))
    : RATES[kind].minutes
  const window = minutes * 60_000

  const key = `${kind}:${sessionID}`
  const hits = (buckets.get(key) ?? []).filter((at) => now - at < window)

  if (hits.length >= limit) {
    const wait = Math.ceil((window - (now - (hits[0] ?? now))) / 1000)
    throw new Error(
      `sessions_${kind} is rate limited to ${limit} per ${minutes} minute${minutes === 1 ? "" : "s"} per session ` +
        `and this session has used them. Wait ${wait}s, or raise the opencode-sessions "rates" option. ` +
        (kind === "start"
          ? "This guards against sessions starting sessions in a runaway chain."
          : kind === "watch"
            ? "This guards against sessions waking each other in a loop."
            : "This guards against two agents messaging each other in a loop; it does not limit how long " +
              "a genuine exchange may run."),
    )
  }

  hits.push(now)
  buckets.set(key, hits)
}
