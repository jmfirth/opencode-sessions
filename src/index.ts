/**
 * opencode-sessions — cross-session tools for OpenCode 2.
 *
 * Adds tools, in the `sessions` tool namespace, so an agent can see, read, and
 * message other sessions in the same background service — and, when enabled,
 * start and clean up sessions of its own:
 *
 *   sessions_list       — enumerate other sessions
 *   sessions_identity   — give this session a name and description
 *   sessions_read       — read another session's recent conversation
 *   sessions_send       — deliver a message to another session
 *   sessions_broadcast  — deliver the same message to several sessions
 *   sessions_start      — start an independent top-level session   (start: true)
 *   sessions_delete     — delete a session this one started        (start: true)
 *
 * sessions_read, sessions_start and sessions_delete each declare their own
 * permission action. The two sending tools share the single "sessions_send"
 * action, mirroring how OpenCode gives edit/write/apply_patch one "edit"
 * action: denying it must deny all outbound messaging, or an agent simply
 * reaches for whichever verb was left enabled.
 *
 * Configuration (plugin options, all optional — passed through the `options`
 * of this package's entry in the OpenCode config's `plugins` list):
 *
 *   accept  "same-directory" (default) | "any" | "none"
 *           which existing sessions may be messaged
 *   accept  also scopes sessions_read; "none" disables messaging, not reading
 *   start   register sessions_start and sessions_delete (default false)
 *   agents  "same" (default) | "any" — whether sessions_start may run an agent
 *           other than the caller's own; "same" stops a plan session starting
 *           a build session to make the edits it may not
 *   nested  let a session that was itself started start more (default false)
 *   fanout  maximum sessions_broadcast recipients (default 10)
 *   rates   per-session budgets, e.g. { "broadcast": { "limit": 3, "minutes": 2 } }
 *           defaults: send 20/5m, broadcast 3/2m, start 5/10m
 *
 * Delivery rides OpenCode's durable session inbox. By default a message lands
 * when the recipient finishes what it is doing; `interrupt: true` ("steer" to
 * OpenCode) lands at its next safe point between steps instead — after a
 * running tool call, never during one. An idle recipient gets either at once.
 *
 * Every message carries its sender's session id and says whether an answer is
 * expected; replies are ordinary sessions_send calls in the other direction.
 */
import { readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { envelope, expectsReply, provenance, type ExpectsReply } from "./lib/envelope.ts"
import { ago, basename, model as formatModel, where } from "./lib/format.ts"
import {
  applyIdentity,
  DESCRIPTION_CHARS,
  holders,
  isAlias,
  readIdentities,
  readIdentity,
  resolveAlias,
  writeIdentity,
  type Identity,
  type IdentityInput,
} from "./lib/identity.ts"
import { chooseModel, type CatalogModel } from "./lib/models.ts"
import { NAMESPACE, PERMISSION, TOOL, toolID, type ToolName } from "./lib/names.ts"
import { startedBy, startedMetadata } from "./lib/ownership.ts"
import { collectPages } from "./lib/paging.ts"
import { assertDeliverable, assertReadable, policy } from "./lib/policy.ts"
import { rateLimit } from "./lib/rate.ts"
import { serial, type Storage } from "./lib/store.ts"
import { render } from "./lib/transcript.ts"
import type { SenderContext, SessionLike } from "./lib/types.ts"

/**
 * The slice of the plugin context opencode-sessions actually uses.
 *
 * The host's own `Plugin.Context` is far wider and its tool-draft generics are
 * effect-schema derived; declaring the members this plugin touches keeps our
 * call sites checked without pretending to restate the host's API.
 */
interface ToolDraft {
  add(tool: {
    name: string
    description: string
    options?: { codemode?: boolean; namespace?: string; permission?: string }
    input: Record<string, unknown>
    execute: (input: any, context: SenderContext) => Promise<{ content: string }>
  }): void
}

interface PluginContext {
  readonly options?: Record<string, unknown>
  readonly tool: { transform: (transform: (draft: ToolDraft) => void) => Promise<void> | void }
  readonly session: {
    create: (input: Record<string, unknown>) => Promise<{ id?: string; data?: { id?: string } }>
    synthetic: (input: Record<string, unknown>) => Promise<unknown>
  }
  /** Absent on OpenCode versions that predate plugin storage; only aliases need it. */
  readonly storage?: Storage
}

const SERVICE = join(
  process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"),
  "opencode",
  "service.json",
)

/** A broadcast recipient, or a placeholder for one that matched no session, saying why. */
type BroadcastTarget = SessionLike & { readonly missing?: string }

const SESSION_LIMIT = 40
const TOTAL_CHARS = 12_000

const LIST = toolID(TOOL.list)
const IDENTITY = toolID(TOOL.identity)
const READ = toolID(TOOL.read)
const SEND = toolID(TOOL.send)
const BROADCAST = toolID(TOOL.broadcast)
const START = toolID(TOOL.start)
const DELETE = toolID(TOOL.delete)

/** Registration options for one of this plugin's tools. */
const options = (permission?: string) => ({
  codemode: false,
  namespace: NAMESPACE,
  ...(permission ? { permission } : {}),
})

const EXPECTS_REPLY_INPUT = {
  type: "string",
  enum: ["yes", "if_useful", "no"],
  description:
    "Whether you expect an answer; the recipient is shown this. yes: you are asking something. " +
    "no: an announcement, or an answer that itself needs no response. if_useful (default): answer " +
    "only with something you need. Never expect a reply to an acknowledgement.",
}

const INTERRUPT_INPUT = {
  type: "boolean",
  description:
    "false (default): the message waits until the recipient finishes what it is doing — its whole " +
    "current run, not just one step. true: it lands at the recipient's next safe point between " +
    "steps, after any running tool call finishes. Only for genuinely urgent messages. An idle " +
    "recipient receives it immediately either way.",
}

// The session list, message history, interrupt and delete are not on the
// plugin's session domain, so they go over HTTP to the same background service
// this plugin is running inside. The registration file is written by the
// service and is re-read per call so a service restart does not strand the
// plugin.
async function api(path: string, method: "GET" | "POST" | "DELETE" = "GET") {
  const service = (() => {
    try {
      return JSON.parse(readFileSync(SERVICE, "utf8"))
    } catch {
      throw new Error(`cannot reach the opencode service: ${SERVICE} is missing or unreadable`)
    }
  })()

  const response = await fetch(`${service.url}${path}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`,
    },
  }).catch(() => {
    throw new Error(`cannot reach the opencode service at ${service.url}`)
  })

  if (response.status === 404) throw new Error("no such session")
  if (!response.ok) throw new Error(`opencode service returned ${response.status} for ${method} ${path}`)
  const text = await response.text()
  return text ? JSON.parse(text) : {}
}

const SESSION_PAGE = 200

// Every session the service knows. Unpaged, /api/session returns only the
// newest 50 — an older session would be invisible to sessions_list and
// "not found" to sessions_send.
const sessions = (): Promise<SessionLike[]> =>
  collectPages<SessionLike>(
    (cursor) =>
      api(`/api/session?limit=${SESSION_PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`),
    SESSION_PAGE,
  )

/** One session by id, straight from the service. */
const session = (id: string): Promise<SessionLike> =>
  api(`/api/session/${encodeURIComponent(id)}`).then((body) => body.data ?? body)

/**
 * The calling session. Directory scoping needs it, so an unidentifiable caller
 * is refused rather than treated as unrestricted.
 */
const caller = (context: SenderContext) =>
  session(context.sessionID).catch((error: unknown) => {
    throw new Error(
      `cannot look up this session (${context.sessionID}) in the opencode service, so cross-session ` +
        `tools are refused: ${(error as { message?: string } | undefined)?.message ?? "unknown error"}`,
    )
  })

/** A session the model named, with a "not found" it can act on. */
const named = (id: string) =>
  session(id).catch((error: unknown) => {
    if ((error as { message?: string } | undefined)?.message === "no such session")
      throw new Error(`no session with id ${id} — call ${LIST} for current ids`)
    throw error
  })

/** A session by id, or undefined only when the service says it does not exist. */
const existing = (id: string) =>
  session(id).catch((error: unknown) => {
    if ((error as { message?: string } | undefined)?.message === "no such session") return undefined
    throw error
  })

/** Storage for aliases, or an error naming what is missing. */
function storage(ctx: PluginContext): Storage {
  if (!ctx.storage)
    throw new Error(
      "this OpenCode version has no plugin storage, so sessions cannot be named — use session ids",
    )
  return ctx.storage
}

/** Resolves `@name` in the caller's directory; anything else is a session id. */
const recipientOf = (ctx: PluginContext, self: SessionLike, to: string) =>
  isAlias(to) ? resolveAlias(storage(ctx), self.location?.directory, to, existing) : named(to)

// `/api/session/active` returns { data: { [sessionID]: { type: "running" } } }.
const active = (): Promise<Record<string, unknown>> =>
  api("/api/session/active").then((body) => body.data ?? {})

/** Running sessions, for display only: an unreachable status endpoint just shows none. */
const running = () => active().catch(() => ({}) as Record<string, unknown>)

/**
 * Whether `id` or any session beneath it is running. Deleting a session takes
 * its subagent sessions with it, so a busy subagent makes the parent busy too.
 * Errors propagate: on the delete path an unknown status must refuse, not pass.
 */
async function busy(id: string): Promise<boolean> {
  const now = await active()
  if (now[id]) return true
  for (const runner of Object.keys(now)) {
    let current: string | undefined = runner
    for (let depth = 0; current && depth < 8; depth++) {
      current = (await session(current).catch(() => undefined))?.parentID
      if (current === id) return true
    }
  }
  return false
}

/**
 * The models offered in a directory, which can differ by its configuration.
 * The service answers an empty list while it is still loading a directory it
 * has not served before, so an empty answer is retried for a few seconds
 * before it is believed.
 */
async function catalog(directory: string): Promise<CatalogModel[]> {
  const path = `/api/model?location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  for (let attempt = 0; ; attempt++) {
    const models: CatalogModel[] = await api(path).then(
      (body) => body.data ?? [],
      (error: unknown) => {
        throw new Error(
          `cannot list the models available in ${directory}, so a model or effort cannot be checked: ` +
            `${(error as { message?: string } | undefined)?.message ?? "unknown error"}`,
          { cause: error },
        )
      },
    )
    if (models.length || attempt >= CATALOG_RETRIES) return models
    await new Promise((resolve) => setTimeout(resolve, CATALOG_RETRY_MS))
  }
}
const CATALOG_RETRIES = 10
const CATALOG_RETRY_MS = 400

/** The parts of a delivery report that differ by timing and reply expectation. */
function delivered(interrupt: boolean, mode: ExpectsReply) {
  return [
    interrupt
      ? "It is in that session's inbox and will reach it at its next safe point between steps."
      : "It is in that session's inbox and will be picked up when it finishes what it is doing.",
    mode === "no"
      ? "You said no reply is expected."
      : "Any reply arrives as a message in this session — end your turn rather than waiting for it.",
  ].join(" ")
}

export default {
  id: "opencode-sessions",
  setup: async (ctx: PluginContext) => {
    const claiming = serial()

    const add =
      (
        name: ToolName,
        permission: string | undefined,
        tool: Omit<Parameters<ToolDraft["add"]>[0], "name" | "options">,
      ) =>
      (draft: ToolDraft) =>
        draft.add({ ...tool, name, options: options(permission) })

    await ctx.tool.transform((tools: ToolDraft) => {
      add(TOOL.list, undefined, {
        description:
          "List other OpenCode sessions available for cross-session communication. Returns each " +
          "session's id, directory, agent, model and effort level (provider/model#effort), how long since it " +
          'was last active, whether it is running right now, and "started by you" for sessions this ' +
          `one started with ${START} — the only ones ${DELETE} will delete. A session ` +
          `that named itself with ${IDENTITY} shows its @name and description; "named x" without the @ is ` +
          "in another directory, where the name does not reach. Titles are auto-generated and often " +
          "duplicated, so address a session by id or @name.",
        input: {
          type: "object",
          properties: {
            all: {
              type: "boolean",
              description:
                "Include subagent sessions and sessions from other directories. Defaults to false, " +
                "which lists top-level sessions in this session's directory plus every session you " +
                "started, wherever it is.",
            },
          },
        },
        execute: async (input: { all?: boolean }, context: SenderContext) => {
          const [self, all, now, identities] = await Promise.all([
            caller(context),
            sessions(),
            running(),
            // For display only, like running(): without names the list is still the list.
            ctx.storage ? readIdentities(ctx.storage).catch(() => new Map<string, Identity>()) : undefined,
          ])

          const matched = all
            .filter((s: SessionLike) => s.id !== self.id)
            .filter(
              (s: SessionLike) =>
                input.all ||
                startedBy(s) === self.id ||
                (!s.parentID && s.location?.directory === self.location?.directory),
            )
            .toSorted((a: SessionLike, b: SessionLike) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0))
          const peers = matched.slice(0, SESSION_LIMIT)

          if (peers.length === 0)
            return {
              content: input.all
                ? "No other sessions exist in this service."
                : "No other sessions in this directory. Retry with all=true to search every directory.",
            }

          const lines = peers.map((s: SessionLike) => {
            const { name, description } = identities?.get(s.id) ?? {}
            const here = s.location?.directory === self.location?.directory
            const tags = [
              name ? (here ? `@${name}` : `named ${name}`) : "",
              now[s.id] ? "running" : "",
              s.parentID ? "subagent" : "",
              startedBy(s) === self.id ? "started by you" : "",
              ago(s.time?.updated),
            ].filter(Boolean)
            return `${s.id}  [${where(s)}] (${tags.join(", ")})  ${s.title ?? ""}${description ? `\n    ${description}` : ""}`
          })

          const hidden = matched.length - peers.length
          if (hidden > 0)
            lines.push(`(${hidden} more not shown — the ${SESSION_LIMIT} most recently active are listed)`)
          return { content: lines.join("\n") }
        },
      })(tools)

      add(TOOL.identity, undefined, {
        description:
          "Give this session a name and a short description, so other sessions in the same directory can " +
          `find it in ${LIST} and message it as @name. It changes only this session's own entry, never its ` +
          "title. Omitted fields keep their value; null clears one. A name already used by another " +
          "session in this directory is refused.",
        input: {
          type: "object",
          properties: {
            name: {
              type: ["string", "null"],
              description:
                'Short name such as "backend": a letter, then letters, digits, "_" or "-", at most 32 ' +
                "characters. Stored in lower case.",
            },
            description: {
              type: ["string", "null"],
              description: `What this session works on, in one line of at most ${DESCRIPTION_CHARS} characters.`,
            },
          },
        },
        execute: async (input: IdentityInput, context: SenderContext) => {
          const store = storage(ctx)
          // One claim at a time: two sessions asking for the same name at once
          // must not both read it as free.
          const identity = await claiming(async () => {
            const [self, current] = await Promise.all([
              caller(context),
              readIdentity(store, context.sessionID),
            ])
            const next = applyIdentity(current, input)
            if (typeof input.name === "string" && next.name) {
              const others = await holders(store, self.location?.directory, next.name, existing)
              if (others.some((s) => s.id !== self.id))
                throw new Error(
                  `@${next.name} is already used by another session in this directory — nothing was changed`,
                )
            }
            await writeIdentity(store, self.id, next)
            return next
          })
          return {
            content:
              `This session is ${context.sessionID}. Name: ${identity.name ? `@${identity.name}` : "none"}. ` +
              `Description: ${identity.description ?? "none"}.`,
          }
        },
      })(tools)

      add(TOOL.read, PERMISSION.read, {
        description:
          "Read another session's recent conversation without disturbing it: no side effects, and it " +
          "works while the session is busy. Prefer it to messaging whenever the answer is already in " +
          "that session's history. Shows user and assistant text, messages from other sessions, and " +
          "shell commands collapsed to one line; reasoning and other tool calls are omitted. Reaches " +
          "the same sessions messaging does: this directory's (subagents included), and any session " +
          'you started — elsewhere only if the "accept" option is "any".',
        input: {
          type: "object",
          properties: {
            session: { type: "string", description: `Target session id, from ${LIST}.` },
            limit: {
              type: "number",
              description: "How many recent messages to read. Defaults to 10, max 50.",
            },
          },
          required: ["session"],
        },
        execute: async (input: { session: string; limit?: number }, context: SenderContext) => {
          if (input.session === context.sessionID)
            throw new Error(`${READ} cannot target the current session; you already have its history`)

          const [self, peer] = await Promise.all([caller(context), named(input.session)])
          assertReadable(ctx, self, peer)

          const limit = Math.min(Math.max(Math.floor(input.limit ?? 10), 1), 50)
          const body = await api(
            `/api/session/${encodeURIComponent(input.session)}/message?limit=${limit}&order=desc`,
          )

          const blocks = (body.data ?? [])
            .map(render)
            .filter((block: string | null): block is string => Boolean(block))
            .toReversed()

          if (blocks.length === 0) return { content: "Session has no readable messages yet." }

          // Keep the most recent messages when the transcript is large.
          const kept: string[] = []
          let total = 0
          for (const block of blocks.toReversed()) {
            if (total + block.length > TOTAL_CHARS) break
            kept.unshift(block)
            total += block.length
          }
          const dropped = blocks.length - kept.length

          return {
            content: (dropped > 0 ? [`(${dropped} older messages omitted)`, ...kept] : kept).join("\n\n"),
          }
        },
      })(tools)

      add(TOOL.send, PERMISSION.send, {
        description:
          "Send a message to an independent, user-visible OpenCode session. The recipient handles it " +
          `in its own conversation and may answer with ${SEND}. This is asynchronous cross-session ` +
          "correspondence, not delegation: use a subagent when work should return a result to this " +
          "session. Do not send acknowledgements, thanks or confirmations — message only when you " +
          "have something the recipient needs. The recipient is shown whether you expect a reply.",
        input: {
          type: "object",
          properties: {
            to: {
              type: "string",
              description: `Target session id, or the @name of a session in this directory, from ${LIST}.`,
            },
            message: {
              type: "string",
              description:
                "What to say. Include enough context to stand alone — the session cannot see your " +
                "conversation, only this message.",
            },
            expects_reply: EXPECTS_REPLY_INPUT,
            interrupt: INTERRUPT_INPUT,
          },
          required: ["to", "message"],
        },
        execute: async (
          input: { to: string; message: string; expects_reply?: ExpectsReply; interrupt?: boolean },
          context: SenderContext,
        ) => {
          if (input.to === context.sessionID) throw new Error(`${SEND} cannot target the current session`)
          if (!input.message?.trim()) throw new Error(`${SEND} requires a non-empty message`)

          const interrupt = input.interrupt === true
          const mode = expectsReply(input.expects_reply)
          const self = await caller(context)
          // Resolved once: everything below uses the id, so a rename from here
          // on cannot redirect the message.
          const recipient = await recipientOf(ctx, self, input.to)
          if (recipient.id === self.id) throw new Error(`${SEND} cannot target the current session`)
          assertDeliverable(ctx, self, recipient)
          rateLimit(ctx, "send", context.sessionID)
          const from = basename(self.location?.directory ?? "")

          await ctx.session.synthetic({
            sessionID: recipient.id,
            description: `Message from ${from}/${context.agent}`,
            delivery: interrupt ? "steer" : "queue",
            resume: true,
            metadata: provenance(context, self, mode),
            text: envelope(context, from, input.message, mode),
          })

          return {
            content: `Sent to ${recipient.id} [${where(recipient)}]. ${delivered(interrupt, mode)}`,
          }
        },
      })(tools)

      add(TOOL.broadcast, PERMISSION.send, {
        description:
          "Send the same message to several sessions at once. Name the recipients in `to`, or pass " +
          "all=true to reach every top-level session in this directory; one of the two is required. " +
          "Each recipient handles it independently, is shown whether you expect a reply, and any " +
          `replies arrive here as separate messages. Prefer ${SEND} for a single target, and ` +
          `${READ} when the answer is already in a session's history.`,
        input: {
          type: "object",
          properties: {
            message: { type: "string", description: "What to say. It must stand alone for every recipient." },
            to: {
              type: "array",
              items: { type: "string" },
              description: `Session ids, or @names of sessions in this directory, from ${LIST}.`,
            },
            all: {
              type: "boolean",
              description: "Reach every top-level session in this directory instead of naming them in `to`.",
            },
            expects_reply: EXPECTS_REPLY_INPUT,
            interrupt: INTERRUPT_INPUT,
          },
          required: ["message"],
        },
        execute: async (
          input: {
            message: string
            to?: string[]
            all?: boolean
            expects_reply?: ExpectsReply
            interrupt?: boolean
          },
          context: SenderContext,
        ) => {
          if (!input.message?.trim()) throw new Error(`${BROADCAST} requires a non-empty message`)

          // Reaching everyone must be a decision, not the default of a forgotten `to`.
          if (!input.to?.length && input.all !== true)
            throw new Error(
              `${BROADCAST} needs recipients: name them in \`to\` (ids or @names from ${LIST}), or pass all=true ` +
                "to reach every top-level session in this directory.",
            )

          const interrupt = input.interrupt === true
          const mode = expectsReply(input.expects_reply)
          const self = await caller(context)

          const matched: BroadcastTarget[] = (
            input.to?.length
              ? await Promise.all(
                  [...new Set(input.to)].map((to) =>
                    isAlias(to)
                      ? recipientOf(ctx, self, to).catch((error: unknown): BroadcastTarget => ({
                          id: to,
                          missing: `failed: ${(error as { message?: string } | undefined)?.message ?? "unknown error"}`,
                        }))
                      : session(to).catch((): BroadcastTarget => ({ id: to, missing: "no such session" })),
                  ),
                )
              : (await sessions()).filter(
                  (s: SessionLike) => !s.parentID && s.location?.directory === self.location?.directory,
                )
          ).filter((s: BroadcastTarget) => s.id !== self.id)
          // Each recipient once, however often it was listed or by which address.
          const targets = [...new Map(matched.map((s) => [s.id, s])).values()]

          if (targets.length === 0) return { content: "No recipients matched — nothing was sent." }

          const limit = policy(ctx).fanout
          if (targets.length > limit)
            throw new Error(
              `${BROADCAST} would reach ${targets.length} sessions, above the configured fanout limit of ${limit}`,
            )

          rateLimit(ctx, "broadcast", context.sessionID)
          const from = basename(self.location?.directory ?? "")
          const results = await Promise.all(
            targets.map(async (target: BroadcastTarget) => {
              if (target.missing) return `${target.id} — ${target.missing}`
              try {
                assertDeliverable(ctx, self, target)
                await ctx.session.synthetic({
                  sessionID: target.id,
                  description: `Broadcast from ${from}/${context.agent}`,
                  delivery: interrupt ? "steer" : "queue",
                  resume: true,
                  metadata: { ...provenance(context, self, mode), broadcast: true },
                  text: envelope(context, from, input.message, mode),
                })
                return `${target.id} [${where(target)}] — sent`
              } catch (error: unknown) {
                return `${target.id} — failed: ${(error as { message?: string } | undefined)?.message ?? "unknown error"}`
              }
            }),
          )

          return {
            content: [
              `Broadcast to ${targets.length} session(s):`,
              ...results,
              delivered(interrupt, mode),
            ].join("\n"),
          }
        },
      })(tools)

      if (!policy(ctx).start) return

      add(TOOL.start, PERMISSION.start, {
        description:
          "Start an independent, persistent, user-visible OpenCode session in a directory and send " +
          "its first message. Use it when the work should become its own lasting conversation that " +
          "the user can open and continue. It uses that directory's configuration. No result comes " +
          `back automatically — it reports to you only if it chooses to message you with ${SEND}. ` +
          "When you need a result returned to this session, use a subagent instead. A session you " +
          `start can later be deleted with ${DELETE}. It runs on this session's own agent. Choose a model ` +
          "and effort level to match the work — a cheaper model for routine tasks, more effort for hard ones.",
        input: {
          type: "object",
          properties: {
            directory: {
              type: "string",
              description: "Absolute path the new session should work in. Must already exist.",
            },
            message: { type: "string", description: "The opening message for the new session." },
            expects_reply: EXPECTS_REPLY_INPUT,
            title: {
              type: "string",
              description: `Optional title, so it is recognisable in ${LIST}.`,
            },
            agent: {
              type: "string",
              description:
                "Agent id for the new session. Defaults to this session's own agent, and must match it " +
                'unless the "agents" option is "any".',
            },
            model: {
              type: "string",
              description:
                `Model as provider/id, the form ${LIST} shows (e.g. openai/gpt-6.2-sol); a ` +
                "provider/id#effort suffix is accepted. Always give the provider: the same id can come " +
                "from several providers. Defaults to the directory's configured model; an unknown model " +
                "is refused with the available ones.",
            },
            effort: {
              type: "string",
              description:
                "Reasoning effort — the model's variant, usually one of none, minimal, low, medium, high, " +
                "xhigh, max; models differ in which they offer. Without model, it applies to this " +
                "session's own model. Defaults to the model's default.",
            },
          },
          required: ["directory", "message"],
        },
        execute: async (
          input: {
            directory: string
            message: string
            expects_reply?: ExpectsReply
            title?: string
            agent?: string
            model?: string
            effort?: string
          },
          context: SenderContext,
        ) => {
          if (!input.message?.trim()) throw new Error(`${START} requires a non-empty message`)
          if (!isAbsolute(input.directory)) throw new Error("directory must be an absolute path")
          if (!statSync(input.directory, { throwIfNoEntry: false })?.isDirectory())
            throw new Error(`no such directory: ${input.directory}`)

          const rules = policy(ctx)
          // Everything that can refuse runs before anything is created.
          const self = await caller(context)
          if (self.parentID)
            throw new Error(
              `${START} is not available to subagent sessions; only a top-level session can start another`,
            )
          if (startedBy(self) && !rules.nested)
            throw new Error(
              `this session was itself started with ${START}, so it cannot start more — that is how a ` +
                'chain of sessions runs away. Set the opencode-sessions "nested" option to allow it.',
            )
          // Every agent's rules begin with allow-all, so a started session on a
          // more capable agent would do what the caller's own agent may not.
          const agent = input.agent ?? context.agent
          if (rules.agents === "same" && agent !== context.agent)
            throw new Error(
              `${START} runs new sessions on this session's own agent (${context.agent}), not ${agent}. ` +
                'Set the opencode-sessions "agents" option to "any" to allow other agents.',
            )
          const model =
            input.model?.trim() || input.effort?.trim()
              ? chooseModel({
                  model: input.model,
                  effort: input.effort,
                  current: self.model,
                  catalog: await catalog(input.directory),
                })
              : undefined
          rateLimit(ctx, "start", context.sessionID)

          const mode = expectsReply(input.expects_reply)
          const created = await ctx.session.create({
            location: { directory: input.directory },
            metadata: startedMetadata(context.sessionID),
            agent,
            ...(model ? { model } : {}),
            ...(input.title ? { title: input.title } : {}),
          })

          const id = created?.id ?? created?.data?.id
          if (!id) throw new Error("session was created but no id was returned")
          const from = basename(self.location?.directory ?? "")

          // The session exists from here on: any failure must name it, or a
          // retry would leave this one behind as an unknown, empty duplicate.
          try {
            await ctx.session.synthetic({
              sessionID: id,
              description: `Opening message from ${from}/${context.agent}`,
              delivery: "queue",
              resume: true,
              metadata: { ...provenance(context, self, mode), started: true },
              text: envelope(context, from, input.message, mode),
            })
          } catch (error: unknown) {
            throw new Error(
              `started ${id} in ${input.directory}, but its opening message failed: ` +
                `${(error as { message?: string } | undefined)?.message ?? "unknown error"}. The session ` +
                `exists — send it the message with ${SEND} to="${id}", or ${DELETE} it. Do not start another.`,
              { cause: error },
            )
          }

          return {
            content:
              `Started ${id} in ${input.directory} on the ${agent} agent` +
              (model ? ` with ${formatModel(model)}` : "") +
              " and sent " +
              `the opening message. It is a normal session — you can ${READ} it, and ${DELETE} it when ` +
              "it is no longer needed. " +
              (mode === "no" ? "You said no reply is expected." : "Any reply will arrive here as a message."),
          }
        },
      })(tools)

      add(TOOL.delete, PERMISSION.delete, {
        description:
          `Permanently delete a session that this session started with ${START}, along with its ` +
          "subagent sessions. Use it to clean up sessions whose work is finished. It refuses any " +
          "session this one did not start (including forks of one it did), and a session that is " +
          "running or has a running subagent unless force is set. This cannot be undone.",
        input: {
          type: "object",
          properties: {
            session: {
              type: "string",
              description: `Id of a session you started, from ${START} or ${LIST}.`,
            },
            force: {
              type: "boolean",
              description: "Interrupt the session first if it is running. Defaults to false.",
            },
          },
          required: ["session"],
        },
        execute: async (input: { session: string; force?: boolean }, context: SenderContext) => {
          if (input.session === context.sessionID)
            throw new Error(`${DELETE} cannot delete the current session`)

          const id = encodeURIComponent(input.session)
          const doomed = await named(input.session)
          if (startedBy(doomed) !== context.sessionID)
            throw new Error(
              `${input.session} was not started by this session, so ${DELETE} will not delete it. ` +
                `It only deletes sessions this session created with ${START}.`,
            )

          // DELETE interrupts running work itself, so this check is the only
          // thing standing between an unforced call and lost work: it must
          // fail closed, which busy() does by letting status errors through.
          const working = await busy(input.session).catch((error: unknown) => {
            throw new Error(
              `cannot tell whether ${input.session} is running, so it was not deleted: ` +
                `${(error as { message?: string } | undefined)?.message ?? "unknown error"}`,
            )
          })
          if (working) {
            if (!input.force)
              throw new Error(
                `${input.session} is running, or one of its subagents is. Pass force: true to interrupt ` +
                  "and delete it.",
              )
            await api(`/api/session/${id}/interrupt`, "POST")
          }

          await api(`/api/session/${id}`, "DELETE")
          return { content: `Deleted ${input.session} [${where(doomed)}] and its subagent sessions.` }
        },
      })(tools)
    })
  },
}
