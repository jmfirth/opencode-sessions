/**
 * Narrow structural types shared by the lib modules.
 *
 * The host's own schemas are effect-schema derived and describe far more than
 * this plugin touches; these interfaces name only the fields this plugin
 * reads, so a shape mismatch shows up at the boundary instead of being smeared
 * across every call site as `any`.
 */

/** A session as seen through the service API or the TUI data cache. */
export interface SessionLike {
  readonly id: string
  readonly parentID?: string
  /** Set on a session forked from another; names the source session. */
  readonly fork?: { readonly sessionID?: string }
  /** Set only once an agent is explicitly selected; absent means the default agent. */
  readonly agent?: string
  /** `variant` is the reasoning effort (e.g. xhigh, high, medium), or "default". */
  readonly model?: { readonly id?: string; readonly providerID?: string; readonly variant?: string }
  readonly title?: string
  readonly location?: { readonly directory?: string }
  /** `idle` is when the last run ended, and `outcome` how. */
  readonly time?: { readonly updated?: number; readonly created?: number; readonly idle?: number }
  readonly outcome?: "succeeded" | "failed" | "interrupted"
  /** Opaque to OpenCode. This plugin owns the "opencode-sessions" key. */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** The per-call tool context: who is sending. */
export interface SenderContext {
  readonly sessionID: string
  readonly agent: string
}

/** Plugin options, as configured for opencode-sessions. */
export interface OptionsSource {
  readonly options?: Record<string, unknown>
}
