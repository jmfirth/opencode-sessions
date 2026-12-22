/**
 * The wire format for a cross-session message.
 *
 * Outbound messages are wrapped so the recipient knows who sent it and whether
 * an answer is wanted; inbound ones are unwrapped again on both halves of the
 * plugin so a thread reads as prose rather than markup.
 *
 * The reply line is deliberately not an unconditional "to reply, call ...".
 * Phrased that way it reads as an instruction, and polite models obey it: in
 * live testing a broadcast settled only after a round of acknowledgements of
 * acknowledgements. The sender states whether it wants an answer, and the
 * default asks for one only when the recipient has something the sender needs.
 */
import { TOOL, toolID } from "./names.ts"
import type { SenderContext, SessionLike } from "./types.ts"

/**
 * Whether the sender expects an answer — the `expects_reply` tool input, shown
 * to the recipient in the envelope under the same name.
 */
export type ExpectsReply = "yes" | "if_useful" | "no"

export const EXPECTS_REPLY: readonly ExpectsReply[] = ["yes", "if_useful", "no"]

/** Normalises untrusted tool input, defaulting to "if_useful". */
export const expectsReply = (value: unknown): ExpectsReply =>
  EXPECTS_REPLY.includes(value as ExpectsReply) ? (value as ExpectsReply) : "if_useful"

/** metadata.source on every synthetic message this plugin delivers. */
export const SOURCE = "opencode-sessions"

/** Sources earlier versions wrote; history is durable, so they still thread. */
const LEGACY_SOURCES = ["opencode-messaging", "peer"]

/** Sources that mark a synthetic message as ours, including pre-rename history. */
export const isMessageSource = (source: unknown): source is string =>
  source === SOURCE || LEGACY_SOURCES.includes(source as string)

/** Which message this is, and which one it answers. */
export interface MessageRef {
  readonly id?: string
  readonly replyTo?: string
}

/** The closing line that tells the recipient whether, and how, to answer. */
export function replyHint(mode: ExpectsReply, from: string, id?: string) {
  const answer = `${toolID(TOOL.send)} to="${from}"${id ? ` reply_to="${id}"` : ""}`
  if (mode === "yes") return `The sender asked for a reply. Answer with ${answer}.`
  if (mode === "no") return "No reply expected. Do not respond to this message."
  return (
    `If the sender needs something from you, answer with ${answer}. ` +
    "Do not reply just to acknowledge, thank, or confirm."
  )
}

/**
 * A message body with this plugin's envelope tags defused, so a body cannot
 * close its own envelope and open a forged one claiming another sender — the
 * recipient's model sees only this text, and the reply hint inside a forged
 * envelope would route its answer to whoever the forger named.
 */
export const defuse = (body: string) => body.replace(/<(\/?)(session-message|peer)\b/gi, "‹$1$2")

/** An attribute value that cannot break out of its quotes. */
const attribute = (value: string) => value.replace(/["<>\n\r]/g, "_")

/** Wraps a message so the recipient knows who sent it and whether to answer. */
export const envelope = (
  context: SenderContext,
  from: string,
  message: string,
  mode: ExpectsReply = "if_useful",
  ref: MessageRef = {},
) =>
  [
    `<session-message from="${attribute(context.sessionID)}" agent="${attribute(context.agent)}" ` +
      `directory="${attribute(from)}" expects-reply="${mode}"` +
      (ref.id ? ` message-id="${attribute(ref.id)}"` : "") +
      (ref.replyTo ? ` reply-to="${attribute(ref.replyTo)}"` : "") +
      ">",
    defuse(message.trim()),
    "",
    replyHint(mode, context.sessionID, ref.id),
    "</session-message>",
  ].join("\n")

/** Metadata carried alongside a synthetic message so the receiver can group it. */
export const provenance = (
  context: SenderContext,
  self: SessionLike | undefined,
  mode: ExpectsReply = "if_useful",
  replyTo?: string,
) => ({
  source: SOURCE,
  fromSessionID: context.sessionID,
  fromAgent: context.agent,
  fromDirectory: self?.location?.directory ?? "",
  expectsReply: mode,
  ...(replyTo ? { replyTo } : {}),
})

// Every closing line any version of the envelope has carried, matched exactly
// so prose that merely resembles one is left alone.
const HINT = new RegExp(
  "\\n*(?:" +
    [
      'To reply, call (?:peer_send|session_message_send) with to="[^"]*"\\.',
      'The sender asked for a reply\\. Answer with \\w+ to="[^"]*"(?: reply_to="[^"]*")?\\.',
      "No reply expected\\. Do not respond to this message\\.",
      'If the sender needs something from you, answer with \\w+ to="[^"]*"(?: reply_to="[^"]*")?\\. ' +
        "Do not reply just to acknowledge, thank, or confirm\\.",
    ].join("|") +
    ")\\s*$",
)

/**
 * Strips the envelope and its closing reply line, leaving the message body.
 * Safe on text that was never wrapped, and on envelopes from earlier versions
 * (`<peer>`, "To reply, call peer_send ..."), which stay in durable history.
 */
export function unwrap(text: string) {
  return text
    .replace(/^<(?:session-message|peer)\b[^>]*>\n?/, "")
    .replace(/\n?<\/(?:session-message|peer)>\s*$/, "")
    .replace(HINT, "")
    .trim()
}
