/**
 * Per-peer conversation threads, derived from one session's own messages.
 *
 * Inbound messages are synthetic messages tagged with this plugin's
 * metadata.source; outbound ones are completed send and broadcast tool calls
 * in assistant messages. A failed, denied or still-running call sent nothing,
 * and a broadcast counts only the recipients its result reports as reached. Nothing extra is stored, so both
 * halves of the plugin can derive the same view. Every name the tools and the
 * source tag have ever had is recognised, because history is durable.
 */
import { isMessageSource, unwrap } from "./envelope.ts"
import { isAlias } from "./identity.ts"
import { BROADCAST_TOOL_IDS, SEND_TOOL_IDS } from "./names.ts"

export type Direction = "in" | "out"

export interface Entry {
  readonly direction: Direction
  readonly text: string
  readonly time: number
}

export interface Thread {
  readonly peerID: string
  readonly entries: Entry[]
}

interface ThreadMessage {
  readonly type?: string
  readonly text?: unknown
  readonly time?: { readonly created?: number }
  readonly metadata?: { readonly source?: string; readonly fromSessionID?: string }
  readonly content?: unknown
}

interface ToolPart {
  readonly type?: string
  readonly name?: string
  readonly state?: {
    readonly status?: string
    readonly input?: { readonly to?: unknown; readonly message?: unknown }
    /** The tool's result: text parts, or a bare string in older history. */
    readonly content?: unknown
    readonly output?: unknown
  }
}

/** The text of a tool call's result, however this history stored it. */
function resultText(state: ToolPart["state"]): string | undefined {
  const content = state?.content ?? state?.output
  if (typeof content === "string") return content
  if (Array.isArray(content))
    return content
      .map((part) =>
        typeof (part as { text?: unknown })?.text === "string" ? (part as { text: string }).text : "",
      )
      .join("\n")
  return undefined
}

/**
 * Who a send reached. One addressed by `@name` is threaded under the id its
 * result reports: the name may since have moved to another session.
 */
function sentTo(state: ToolPart["state"]): string | undefined {
  const to = state?.input?.to
  if (typeof to !== "string" || !to) return undefined
  return isAlias(to) ? /^Sent to (\S+) \[/.exec(resultText(state) ?? "")?.[1] : to
}

/** A broadcast result line per recipient: `<id> [where] — sent`, or "— delivered" in older history. */
const REACHED = /^(\S+)(?: \[[^\]]*\])? — (?:sent|delivered)$/gm

/**
 * Who a broadcast actually reached. Its result lists every recipient, including
 * those an all=true broadcast matched at the time; without a readable result
 * (older history), the addressed `to` list is the best record there is.
 */
function reached(state: ToolPart["state"]): string[] {
  const text = resultText(state)
  if (text !== undefined && /^Broadcast/m.test(text))
    return [...text.matchAll(REACHED)].map((m) => m[1] as string)
  return Array.isArray(state?.input?.to)
    ? state.input.to.filter((to): to is string => typeof to === "string" && to.length > 0 && !isAlias(to))
    : []
}

/** Groups one session's messages into a two-way thread per peer, oldest first. */
export function threads(messages: readonly unknown[] | undefined): Thread[] {
  const grouped = new Map<string, Entry[]>()
  const add = (peerID: string, entry: Entry) => {
    const existing = grouped.get(peerID)
    if (existing) existing.push(entry)
    else grouped.set(peerID, [entry])
  }

  for (const raw of messages ?? []) {
    const message = (raw ?? {}) as ThreadMessage
    const time = message.time?.created ?? 0

    if (message.type === "synthetic" && isMessageSource(message.metadata?.source)) {
      const from = message.metadata.fromSessionID
      if (from) add(from, { direction: "in", text: unwrap(String(message.text ?? "")), time })
      continue
    }

    if (message.type === "assistant" && Array.isArray(message.content)) {
      for (const rawPart of message.content as unknown[]) {
        const part = (rawPart ?? {}) as ToolPart
        if (part.type !== "tool") continue
        // Only a finished call sent anything. Older history may lack a status.
        const status = part.state?.status
        if (status !== undefined && status !== "completed") continue
        const input = part.state?.input
        const text = String(input?.message ?? "").trim()
        if (SEND_TOOL_IDS.includes(part.name ?? "")) {
          const to = sentTo(part.state)
          if (to) add(to, { direction: "out", text, time })
        } else if (BROADCAST_TOOL_IDS.includes(part.name ?? "")) {
          for (const to of new Set(reached(part.state))) add(to, { direction: "out", text, time })
        }
      }
    }
  }

  return [...grouped.entries()]
    .map(([peerID, entries]) => ({ peerID, entries: entries.toSorted((a, b) => a.time - b.time) }))
    .toSorted((a, b) => (b.entries.at(-1)?.time ?? 0) - (a.entries.at(-1)?.time ?? 0))
}
