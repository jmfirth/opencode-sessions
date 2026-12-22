/**
 * Session aliases: an optional name and description a session gives itself.
 *
 * A name is an address (`@backend`), never a credential: it resolves to one
 * session id and everything after that — permission, scope, limits, delivery —
 * runs on the id. Names are scoped to a directory, the session's current one,
 * so two projects can each have a `backend`.
 *
 * Uniqueness is checked when a name is claimed and again whenever it is used.
 * The second check is the one that counts: a session can be moved into a
 * directory where its name is already taken, and an ambiguous name must reach
 * nobody rather than somebody.
 */
import { scanAll, type Storage } from "./store.ts"
import type { SessionLike } from "./types.ts"

export interface Identity {
  readonly name?: string
  readonly description?: string
}

/** Fields to change: absent keeps the current value, null clears it. */
export interface IdentityInput {
  readonly name?: string | null
  readonly description?: string | null
}

export const DESCRIPTION_CHARS = 160

const PREFIX = "identity:"
const NAME = /^[a-z][a-z0-9_-]{0,31}$/
const NOT_ONE_LINE = /[\p{Cc}\u2028\u2029]/u

/** Whether a recipient is addressed by name rather than by session id. */
export const isAlias = (to: string) => to.startsWith("@")

/** A validated name in its stored, lower-case form. */
function parseName(value: unknown): string {
  const name = typeof value === "string" ? value.toLowerCase() : ""
  if (!NAME.test(name))
    throw new Error(
      `invalid name ${JSON.stringify(value)}: use 1-32 letters, digits, "_" or "-", starting with a letter ` +
        '(no "@" — that is only for addressing). Pass null to clear the name.',
    )
  return name
}

function parseDescription(value: unknown): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error("invalid description: it must be non-empty text. Pass null to clear it.")
  if (NOT_ONE_LINE.test(value))
    throw new Error("invalid description: it must be a single line without control characters")
  const description = value.trim()
  if (description.length > DESCRIPTION_CHARS)
    throw new Error(
      `invalid description: ${description.length} characters, over the limit of ${DESCRIPTION_CHARS}`,
    )
  return description
}

/** `current` with `input` applied. Throws before anything changes if either field is invalid. */
export function applyIdentity(current: Identity, input: IdentityInput): Identity {
  const name =
    input.name === undefined ? current.name : input.name === null ? undefined : parseName(input.name)
  const description =
    input.description === undefined
      ? current.description
      : input.description === null
        ? undefined
        : parseDescription(input.description)
  return { ...(name ? { name } : {}), ...(description ? { description } : {}) }
}

/** The identity `sessionID` gave itself; empty when it never did. */
export const readIdentity = async (storage: Storage, sessionID: string): Promise<Identity> =>
  ((await storage.get(PREFIX + sessionID)) as Identity | undefined) ?? {}

export const writeIdentity = (storage: Storage, sessionID: string, identity: Identity): Promise<void> =>
  identity.name || identity.description
    ? storage.set(PREFIX + sessionID, identity)
    : storage.remove(PREFIX + sessionID)

/** Every recorded identity, by session id. */
export const readIdentities = (storage: Storage) => scanAll(storage, PREFIX) as Promise<Map<string, Identity>>

/**
 * The live sessions in `directory` that call themselves `name`.
 *
 * `find` looks a session up by id, answering undefined only when it no longer
 * exists; such a record is dropped, which is what frees a deleted session's
 * name. Any other lookup failure propagates, so an unreachable service can
 * never make an ambiguous name look unique.
 */
export async function holders(
  storage: Storage,
  directory: string | undefined,
  name: string,
  find: (id: string) => Promise<SessionLike | undefined>,
): Promise<SessionLike[]> {
  if (!directory) throw new Error("cannot determine this session's directory, so names cannot be resolved")
  const named = [...(await readIdentities(storage))].filter(([, identity]) => identity.name === name)
  const found = await Promise.all(
    named.map(async ([id]) => {
      const session = await find(id)
      if (!session) await storage.remove(PREFIX + id)
      return session
    }),
  )
  return found.filter((s): s is SessionLike => s !== undefined && s.location?.directory === directory)
}

/** The one session `@name` addresses from `directory`, or an error that sends nothing. */
export async function resolveAlias(
  storage: Storage,
  directory: string | undefined,
  alias: string,
  find: (id: string) => Promise<SessionLike | undefined>,
): Promise<SessionLike> {
  const name = parseName(alias.slice(1))
  const [match, ...others] = await holders(storage, directory, name, find)
  if (!match) throw new Error(`no session in this directory is named @${name} — address it by session id`)
  if (others.length > 0)
    throw new Error(
      `@${name} is ambiguous: ${others.length + 1} sessions in this directory use it — address one by session id`,
    )
  return match
}
