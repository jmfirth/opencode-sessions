/**
 * Delivery policy, from this plugin's config options.
 *
 *   accept    "same-directory" (default) | "any" | "none"
 *   start     register sessions_start and sessions_delete (default false)
 *   agents    "same" (default) | "any" — which agent sessions_start may run
 *   nested    let a started session start sessions of its own (default false)
 *   fanout    maximum sessions_broadcast recipients (default 10)
 *   multiServe  { enabled } — cooperate with other OpenCode servers (default off)
 *
 * `accept` defaults to "same-directory" so an agent cannot reach into work in
 * an unrelated project without the user opting in. It governs messaging
 * sessions that already exist; sessions_start is deliberately not bound by it,
 * because starting your own session elsewhere does not interrupt anyone.
 *
 * A session started with sessions_start and the session that started it may
 * always message each other: starting a session elsewhere is the consent, and
 * a started session that could not report back to its starter would be
 * useless under the default. Only accept "none" overrides that.
 *
 * sessions_read follows the same directory scope (see assertReadable), and an
 * unidentifiable caller is refused rather than treated as unrestricted.
 *
 * This is the receiving side's consent, but it is enforced by the *sender*:
 * a synthetic message is injected directly into the target, so the recipient
 * never runs code that could refuse it. Within one user's daemon that is
 * coherent; it is not a defense against a sender that ignores it. Send-side
 * permission actions are the enforceable control.
 */
import { startedBy } from "./ownership.ts"
import type { OptionsSource, SessionLike } from "./types.ts"

export type Accept = "any" | "same-directory" | "none"

export interface Policy {
  readonly accept: Accept
  readonly start: boolean
  readonly agents: "same" | "any"
  readonly nested: boolean
  readonly fanout: number
  readonly multiServe: boolean
}

export function policy(ctx: OptionsSource): Policy {
  const options = (ctx.options ?? {}) as Record<string, unknown>
  const accept = ["any", "same-directory", "none"].includes(options.accept as string)
    ? (options.accept as Accept)
    : "same-directory"
  return {
    accept,
    start: options.start === true,
    agents: options.agents === "any" ? "any" : "same",
    nested: options.nested === true,
    multiServe: (options.multiServe as { enabled?: unknown } | undefined)?.enabled === true,
    fanout: Number.isFinite(options.fanout) ? Math.max(1, Math.floor(options.fanout as number)) : 10,
  }
}

/**
 * Whether `target` lies within the caller's reach under `accept`: the same
 * directory by default, anywhere with "any", and always a session the caller
 * started or was started by. Shared by messaging and reading, so the default
 * keeps an agent out of an unrelated project either way.
 */
function assertInScope(rules: Policy, self: SessionLike, target: SessionLike, verb: string) {
  if (startedBy(target) === self.id || startedBy(self) === target.id) return
  if (rules.accept === "any") return
  const here = self.location?.directory
  // Fail closed: without the caller's own directory there is no "same" to compare.
  if (!here) throw new Error(`cannot determine this session's directory, so it will not ${verb} ${target.id}`)
  if (target.location?.directory !== here)
    throw new Error(
      `${target.id} works in ${target.location?.directory ?? "another directory"}, outside this session's ` +
        `${here}. opencode-sessions only ${verb}s sessions in the same directory by default; ` +
        'set its "accept" option to "any" to allow cross-directory access.',
    )
}

/** Throws unless the caller may message `target`. */
export function assertDeliverable(ctx: OptionsSource, self: SessionLike, target: SessionLike) {
  const rules = policy(ctx)
  if (rules.accept === "none")
    throw new Error(
      'cross-session messaging is disabled — set the opencode-sessions "accept" option to enable it',
    )
  assertInScope(rules, self, target, "message")
}

/**
 * Throws unless the caller may read `target`'s transcript. Reading follows the
 * same directory scope as messaging; accept "none" disables messaging only, so
 * there it reads like the default.
 */
export function assertReadable(ctx: OptionsSource, self: SessionLike, target: SessionLike) {
  const rules = policy(ctx)
  assertInScope(
    rules.accept === "none" ? { ...rules, accept: "same-directory" } : rules,
    self,
    target,
    "read",
  )
}
