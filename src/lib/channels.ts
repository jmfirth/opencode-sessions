/**
 * Channels: opt-in groups of sessions a broadcast can address as `#name`.
 *
 * A channel is only its membership. It is not created or owned, holds no
 * messages, and grants nothing: a message to it is an ordinary broadcast to
 * whoever has joined, checked recipient by recipient.
 *
 * Each session's memberships are one record under its own id, so only that
 * session's calls ever write it, and a fork or subagent starts with none.
 * Scope is the member's current directory, so `#api` in two projects is two
 * channels.
 */
import { scanAll, type Storage } from "./store.ts"
import type { SessionLike } from "./types.ts"

const PREFIX = "channels:"
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/

/** Whether a broadcast recipient is a channel rather than a session id. */
export const isChannel = (to: string) => to.startsWith("#")

/** A validated channel name, lower-case and without its `#`. */
export function parseChannel(value: unknown): string {
  const name = typeof value === "string" ? value.toLowerCase().replace(/^#/, "") : ""
  if (!NAME.test(name))
    throw new Error(
      `invalid channel ${JSON.stringify(value)}: use 1-32 letters, digits, "_" or "-", starting with a ` +
        'letter or digit, e.g. "#api-design"',
    )
  return name
}

/** The channels `sessionID` has joined. */
export const joined = async (storage: Storage, sessionID: string): Promise<readonly string[]> =>
  ((await storage.get(PREFIX + sessionID)) as readonly string[] | undefined) ?? []

/** Adds or removes one membership; doing either twice changes nothing. Returns what remains. */
export async function setMembership(
  storage: Storage,
  sessionID: string,
  channel: string,
  member: boolean,
): Promise<readonly string[]> {
  const others = (await joined(storage, sessionID)).filter((name) => name !== channel)
  const next = member ? [...others, channel].toSorted() : others
  await (next.length > 0 ? storage.set(PREFIX + sessionID, next) : storage.remove(PREFIX + sessionID))
  return next
}

/** Every session's channels, by session id. */
export const readMemberships = (storage: Storage) =>
  scanAll(storage, PREFIX) as Promise<Map<string, readonly string[]>>

/**
 * The live members of `channel` in `directory`. `find` answers undefined only
 * for a session that no longer exists, whose record is then dropped; any other
 * lookup failure propagates, so members are never left out silently.
 */
export async function members(
  storage: Storage,
  directory: string | undefined,
  channel: string,
  find: (id: string) => Promise<SessionLike | undefined>,
): Promise<SessionLike[]> {
  if (!directory) throw new Error("cannot determine this session's directory, so channels cannot be resolved")
  const ids = [...(await readMemberships(storage))]
    .filter(([, names]) => names.includes(channel))
    .map(([id]) => id)
  const found = await Promise.all(
    ids.map(async (id) => {
      const session = await find(id)
      if (!session) await storage.remove(PREFIX + id)
      return session
    }),
  )
  return found.filter((s): s is SessionLike => s !== undefined && s.location?.directory === directory)
}
