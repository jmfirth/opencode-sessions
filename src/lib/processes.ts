/**
 * Which OpenCode server process is running a session.
 *
 * Several servers (one per IDE, plus the background service) can share one
 * session database. Each sees every session, but a run belongs to the process
 * that started it, and `/api/session/active` covers only the process asked.
 * This module lets the plugin instances ask each other.
 *
 * What a process can vouch for is its own runs: `session.wait` stays pending
 * only in the process running the session, and unlike events it is still right
 * after a plugin reload. OpenCode has no signal for who has an idle session
 * open, so an idle session is reported as unknown, never as idle somewhere.
 *
 * Read-only: nothing here delivers a message or carries message text, a
 * password or an address.
 */
import { createHash, randomUUID } from "node:crypto"
import { readdir, realpath, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { ask, listen, privateDirectory } from "./endpoint.ts"
import type { SessionLike } from "./types.ts"

const VERSION = 1
const MAX_IDS = 200
/** `session.wait` settles at once for a session not running here; this long means it is. */
const RUNNING_AFTER_MS = 400
const ANSWER_MS = 1_500

export type Status =
  | { readonly kind: "local" | "unknown" | "unavailable" }
  | { readonly kind: "remote"; readonly process: string }
  | { readonly kind: "conflict"; readonly count: number }

/** The members of the plugin context this module needs; older hosts lack some. */
export interface ProcessContext {
  readonly location?: { readonly directory?: string }
  readonly session: {
    readonly get?: (input: { sessionID: string }) => Promise<SessionLike>
    readonly wait?: (input: { sessionID: string }) => Promise<unknown>
  }
  readonly storage?: {
    set(key: string, value: any): Promise<void>
    scan(options: { prefix: string }): Promise<{ readonly entries: readonly { readonly key: string }[] }>
  }
}

export interface Processes {
  /** The status of each session, in one request per process. */
  statuses(ids: readonly string[]): Promise<Map<string, Status>>
  close(): Promise<void>
}

/** Shared by every plugin instance in this process, across directories and reloads. */
const PROCESS = Symbol.for("opencode-sessions.process")
const processID = () => ((globalThis as { [PROCESS]?: string })[PROCESS] ??= randomUUID())

const runtimeDirectory = () =>
  join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "opencode-sessions", "run")

const DATA = "data:"

/**
 * An id for the session database, so servers on different ones ignore each
 * other. Storage has no compare-and-set: servers starting together may each
 * write a candidate, and all of them settle on the lowest.
 */
async function dataID(storage: NonNullable<ProcessContext["storage"]>) {
  const lowest = async () => (await storage.scan({ prefix: DATA })).entries.map((e) => e.key).toSorted()[0]
  const found = await lowest()
  if (found) return found
  await storage.set(DATA + randomUUID(), true)
  return lowest()
}

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= MAX_IDS && value.every((id) => typeof id === "string")

/** Joins the other servers on this machine. Throws when that cannot be done safely. */
export async function connect(ctx: ProcessContext, root = runtimeDirectory(), self = processID()) {
  const { get, wait } = ctx.session
  const { storage } = ctx
  if (process.platform !== "darwin" && process.platform !== "linux")
    throw new Error(`it supports macOS and Linux, not ${process.platform}`)
  if (!get || !wait || !storage || !ctx.location?.directory)
    throw new Error("this OpenCode version does not give plugins the session API it needs")

  const directory = await realpath(ctx.location.directory)
  await privateDirectory(root)
  await dataID(storage)

  const runningHere = async (ids: readonly string[]) => {
    const results = await Promise.all(
      ids.map(async (id) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const pending = new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), RUNNING_AFTER_MS)
        })
        return Promise.race([wait({ sessionID: id }).then(() => false), pending]).finally(() =>
          clearTimeout(timer),
        )
      }),
    )
    return ids.filter((_, index) => results[index])
  }

  /** Only sessions of this directory are answered for, whatever was asked. */
  const inDirectory = async (id: string) => {
    const at = (await get({ sessionID: id }).catch(() => undefined))?.location?.directory
    return at !== undefined && (await realpath(at).catch(() => at)) === directory
  }

  const answer = async (request: unknown) => {
    const { version, data, ids } = (request ?? {}) as Record<string, unknown>
    const identity = { version: VERSION, data: await dataID(storage), process: self }
    if (version !== VERSION || !strings(ids)) return { ...identity, error: "unsupported request" }
    if (data !== identity.data) return { ...identity, running: [] }
    const allowed = await Promise.all(ids.map(inDirectory))
    return { ...identity, running: await runningHere(ids.filter((_, index) => allowed[index])) }
  }

  // Peers look only at sockets of their own directory, so its hash leads the name.
  // The pid only helps to clear up after a crash; it never identifies a process.
  const prefix = `${createHash("sha256").update(directory).digest("hex").slice(0, 12)}-`
  const own = `${prefix}${process.pid}-${randomUUID().slice(0, 8)}.sock`
  const close = await listen(join(root, own), answer)

  /** Who else runs which of `ids`, and whether every process there is answered. */
  const survey = async (ids: readonly string[]) => {
    const names = (await readdir(root)).filter((name) => name.startsWith(prefix) && name !== own)
    const data = await dataID(storage)
    const runners = new Map<string, Set<string>>()
    let complete = true
    await Promise.all(
      names.map(async (name) => {
        const reply = await ask(join(root, name), { version: VERSION, data, ids }, ANSWER_MS)
        if (reply === "gone") return forget(join(root, name), name)
        const body = (reply === "silent" ? {} : (reply.value ?? {})) as Record<string, unknown>
        if (body.version !== VERSION || typeof body.process !== "string" || !strings(body.running)) {
          complete = false
          return
        }
        if (body.data !== data || body.process === self) return
        for (const id of body.running)
          runners.set(id, (runners.get(id) ?? new Set<string>()).add(body.process))
      }),
    )
    return { runners, complete }
  }

  const processes: Processes = {
    close,
    statuses: async (ids) => {
      const [here, { runners, complete }] = await Promise.all([runningHere(ids), survey(ids)])
      const local = new Set(here)
      return new Map(
        ids.map((id): [string, Status] => {
          const others = [...(runners.get(id) ?? [])]
          const count = others.length + (local.has(id) ? 1 : 0)
          if (count > 1) return [id, { kind: "conflict", count }]
          if (local.has(id)) return [id, { kind: "local" }]
          if (others[0]) return [id, { kind: "remote", process: others[0].slice(0, 4) }]
          return [id, { kind: complete ? "unknown" : "unavailable" }]
        }),
      )
    },
  }
  return processes
}

/** Removes a socket left by a crash: nothing listens on it and its process no longer exists. */
async function forget(path: string, name: string) {
  const pid = Number(/-(\d+)-/.exec(name)?.[1])
  if (!pid) return
  try {
    process.kill(pid, 0)
  } catch (error: unknown) {
    if ((error as { code?: string }).code === "ESRCH") await rm(path, { force: true }).catch(() => undefined)
  }
}

/** A status as shown in a session list. */
export function describe(status: Status | undefined) {
  if (status?.kind === "local") return "running · local"
  if (status?.kind === "remote") return `running · remote ${status.process}`
  if (status?.kind === "conflict") return `conflict: running in ${status.count} processes`
  return status?.kind === "unknown" ? "unknown · unbound" : "unavailable"
}

/**
 * Throws when delivering from this process would start a second run of a
 * session, or when that cannot be ruled out. An unknown status passes: no
 * process that answered is running the session.
 */
export function assertNotElsewhere(id: string, status: Status | undefined) {
  if (status?.kind === "local" || status?.kind === "unknown") return
  throw new Error(
    status?.kind === "remote"
      ? `${id} is running in another OpenCode process (${status.process}). Sending from here would start a ` +
          "second run of it in this process, so nothing was sent"
      : status?.kind === "conflict"
        ? `${id} is running in ${status.count} OpenCode processes at once, so nothing was sent`
        : `another OpenCode process did not answer, so ${id} may be running there; nothing was sent`,
  )
}
