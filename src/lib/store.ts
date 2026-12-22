/**
 * This plugin's durable key-value storage, as OpenCode provides it.
 *
 * It is private to the plugin and shared by every directory the service has
 * loaded, and it survives reloads and restarts. Records are keyed by the id of
 * the session they describe rather than kept in session metadata, because
 * OpenCode copies metadata into forks and subagents, and because metadata has
 * other owners whose keys a rewrite could clobber.
 */
export interface Storage {
  get(key: string): Promise<unknown>
  set(key: string, value: any): Promise<void>
  remove(key: string): Promise<void>
  scan(options: { prefix: string; after?: string; limit?: number }): Promise<{
    readonly entries: readonly { readonly key: string; readonly value: unknown }[]
    readonly next?: string
  }>
}

/** Every record under `prefix`, keyed by the remainder of its key. */
export async function scanAll(storage: Storage, prefix: string): Promise<Map<string, unknown>> {
  const found = new Map<string, unknown>()
  let after: string | undefined
  do {
    const page = await storage.scan({ prefix, ...(after ? { after } : {}) })
    for (const { key, value } of page.entries) found.set(key.slice(prefix.length), value)
    after = page.next
  } while (after)
  return found
}

/**
 * Runs tasks one at a time. Storage has no compare-and-set, so a read followed
 * by a write that depends on it has to be kept from interleaving with another.
 */
export function serial() {
  let last: Promise<unknown> = Promise.resolve()
  return <T>(task: () => Promise<T>): Promise<T> => {
    const result = last.then(task)
    last = result.catch(() => undefined)
    return result
  }
}
