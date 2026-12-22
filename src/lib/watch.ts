/**
 * One-shot watches: tell a session when another's current run ends.
 *
 * Each watch is a single wait on the service, which answers once the target is
 * idle — at once if that already happened. So there is no gap between reading
 * the status and listening for the change, no event that could fire twice, and
 * no polling, by this plugin or by the model.
 *
 * Watches live in memory and end with the plugin instance. A lost watch costs
 * a missed notice; one restored after a restart would wake a session over a
 * run that ended long ago.
 */
import { SOURCE } from "./envelope.ts"
import { where } from "./format.ts"
import type { SessionLike } from "./types.ts"

/** How a watched run ended; "ended" when the service does not say. */
export type Ending = "succeeded" | "failed" | "interrupted" | "deleted" | "ended"

export interface Service {
  /** Whether a session is running. Throws when that cannot be told. */
  running(id: string): Promise<boolean>
  /** Settles once a session is idle, or is gone. */
  wait(id: string): Promise<unknown>
  /** A session by id, or undefined when it no longer exists. */
  find(id: string): Promise<SessionLike | undefined>
  /** Delivers a notice to the watching session. */
  notify(watcher: string, notice: { text: string; metadata: Record<string, string> }): Promise<unknown>
}

const SETTLE_MS = 100
const SETTLE_TRIES = 10

/**
 * How the run that was in progress at `since` ended. An interrupted run goes
 * idle a moment before its outcome is recorded, so an older record is re-read
 * briefly rather than reported as this run's.
 */
async function ending(service: Service, id: string, since: number): Promise<Ending> {
  for (let attempt = 0; attempt < SETTLE_TRIES; attempt++) {
    const session = await service.find(id)
    if (!session) return "deleted"
    if (session.outcome && (session.time?.idle ?? 0) >= since) return session.outcome
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
  }
  return "ended"
}

function notice(target: SessionLike, how: Ending) {
  const what =
    how === "deleted"
      ? "was deleted."
      : `is idle: the run you were watching ${how === "ended" ? "ended" : how}. That is how the run ended, ` +
        "not whether its task is complete or correct."
  return [
    `<session-watch session="${target.id}" ended="${how}">`,
    `${target.id} [${where(target)}] ${what} This watch is finished. No reply is needed.`,
    "</session-watch>",
  ].join("\n")
}

export function watches(service: Service) {
  const live = new Map<string, { readonly watcher: string; readonly target: string }>()
  let count = 0

  return {
    /** Watches `target`'s current run. Undefined, with nothing left behind, when it is already idle. */
    async add(watcher: string, target: SessionLike): Promise<string | undefined> {
      const since = Date.now()
      if (!(await service.running(target.id))) return undefined
      // Asking twice about one run is one question, and gets one notice.
      for (const [id, watch] of live) if (watch.watcher === watcher && watch.target === target.id) return id
      const id = `watch_${since.toString(36)}_${++count}`
      live.set(id, { watcher, target: target.id })
      void service
        .wait(target.id)
        .catch(() => undefined) // Deleted, most likely; the lookup below tells.
        .then(async () => {
          const how = live.has(id)
            ? await ending(service, target.id, since).catch((): Ending => "ended")
            : undefined
          // Cancelled, or the plugin unloaded, while waiting.
          if (!how || !live.delete(id)) return
          await service.notify(watcher, {
            text: notice(target, how),
            metadata: { source: SOURCE, watch: id },
          })
        })
        // The watching session is gone, so there is nobody to tell.
        .catch(() => undefined)
      return id
    },

    /** Cancels one of `watcher`'s own watches; false when it has none by that id. */
    remove: (watcher: string, id: string): boolean => live.get(id)?.watcher === watcher && live.delete(id),

    clear: () => live.clear(),
  }
}
