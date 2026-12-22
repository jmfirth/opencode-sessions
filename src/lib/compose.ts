/**
 * Messages written in the TUI rather than sent by a model's tool call.
 *
 * They ride the same inbox, envelope and policy as sessions_send. What differs
 * is the record: there is no tool call in the sending session to derive an
 * outbound entry from, and inventing one would put words in the model's mouth.
 * The recipient's own copy is the record instead — it names the sending
 * session in its metadata — so nothing extra is stored and a revert there
 * removes the entry here too.
 *
 * `origin: "tui"` says which route a message took. It is deliberately not a
 * claim that a person wrote it: any client of the service could set it.
 */
import { envelope, isMessageSource, provenance, unwrap } from "./envelope.ts"
import { basename } from "./format.ts"
import { assertDeliverable } from "./policy.ts"
import { rateLimit } from "./rate.ts"
import type { Entry } from "./threads.ts"
import type { OptionsSource, SessionLike } from "./types.ts"

const ORIGIN = "tui"

/**
 * How the TUI half asks the server half to send. OpenCode gives plugin options
 * to the server half alone, so only it can honour `accept` and `rates` — and
 * there a composed message draws on the same send budget as the model's own.
 */
export const COMPOSE_RPC = {
  id: "opencode-sessions",
  methods: {
    compose: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          to: { type: "string" },
          message: { type: "string" },
        },
        required: ["sessionID", "to", "message"],
        additionalProperties: false,
      },
      output: { type: "object" },
      errors: { refused: { type: "object" } },
    },
  },
  events: {},
} as const

export interface ComposeInput {
  readonly sessionID: string
  readonly to: string
  readonly message: string
}

/** What sending needs from the service; the server half supplies its own. */
export interface ComposeService {
  find(id: string): Promise<SessionLike>
  synthetic(input: Record<string, unknown>): Promise<unknown>
}

/** Queues a composed message, under the rules sessions_send follows. */
export async function sendComposed(source: OptionsSource, service: ComposeService, input: ComposeInput) {
  if (!input.message.trim()) throw new Error("a message cannot be empty")
  if (input.to === input.sessionID) throw new Error("a session cannot message itself")
  const [self, peer] = await Promise.all([service.find(input.sessionID), service.find(input.to)])
  assertDeliverable(source, self, peer)
  rateLimit(source, "send", self.id)
  const from = basename(self.location?.directory ?? "")
  const sender = { sessionID: self.id, agent: ORIGIN }
  await service.synthetic({
    sessionID: peer.id,
    description: `Message from ${from}/${ORIGIN}`,
    delivery: "queue",
    resume: true,
    metadata: { ...provenance(sender, self), origin: ORIGIN },
    text: envelope(sender, from, input.message),
  })
}

/**
 * Asks for a message and sends it, asking again with the draft intact if
 * sending fails. Resolves true once queued, false when cancelled or left
 * empty. The prompt is closed while a send is in flight, so pressing enter
 * twice cannot send twice.
 */
export async function composeWith(steps: {
  ask(draft: string): Promise<string | undefined>
  send(text: string): Promise<void>
  failed(error: unknown): void
}): Promise<boolean> {
  let draft = ""
  for (;;) {
    const text = await steps.ask(draft)
    if (!text?.trim()) return false
    draft = text
    try {
      await steps.send(text)
      return true
    } catch (error: unknown) {
      steps.failed(error)
    }
  }
}

interface Received {
  readonly id?: string
  readonly type?: string
  readonly text?: unknown
  readonly time?: { readonly created?: number }
  readonly metadata?: Record<string, unknown>
}

/** An inbox item: the same message, before the recipient has picked it up. */
interface Pending {
  readonly id?: string
  readonly type?: string
  readonly time?: { readonly created?: number }
  readonly timeCreated?: number
  readonly payload?: { readonly text?: unknown; readonly metadata?: Record<string, unknown> }
}

/** Outbound entries for messages composed in `sessionID`, found in the peer's history and inbox. */
export function composedEntries(
  sessionID: string,
  peerMessages: readonly unknown[],
  peerInbox: readonly unknown[],
): Entry[] {
  const waiting = (peerInbox as readonly Pending[]).map((item): Received => ({
    id: item.id,
    type: item.type,
    text: item.payload?.text,
    metadata: item.payload?.metadata,
    time: { created: item.time?.created ?? item.timeCreated },
  }))
  const seen = new Set<string>()
  // History first: a message picked up between the two reads appears in both.
  return [...(peerMessages as readonly Received[]), ...waiting].flatMap((message) => {
    const { type, metadata, id } = message
    if (type !== "synthetic" || !isMessageSource(metadata?.source)) return []
    if (metadata?.origin !== ORIGIN || metadata.fromSessionID !== sessionID) return []
    if (id && seen.has(id)) return []
    if (id) seen.add(id)
    return [
      {
        direction: "out" as const,
        text: unwrap(String(message.text ?? "")),
        time: message.time?.created ?? 0,
      },
    ]
  })
}
