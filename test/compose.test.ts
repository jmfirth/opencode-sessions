import { beforeEach, describe, expect, it, vi } from "vitest"
import { composedEntries, composeWith, sendComposed } from "../src/lib/compose.ts"
import { resetBuckets } from "../src/lib/rate.ts"
import type { SessionLike } from "../src/lib/types.ts"

const sessions: Record<string, SessionLike> = {
  ses_me: { id: "ses_me", location: { directory: "/w/one" } },
  ses_near: { id: "ses_near", location: { directory: "/w/one" } },
  ses_far: { id: "ses_far", location: { directory: "/w/two" } },
}

type Sent = { sessionID: string; text: string; metadata: Record<string, string> }

function service() {
  const sent: Sent[] = []
  return {
    sent,
    find: async (id: string) => sessions[id] as SessionLike,
    synthetic: async (input: Record<string, unknown>) => void sent.push(input as Sent),
  }
}

const near = { sessionID: "ses_me", to: "ses_near", message: "hello" }

beforeEach(() => resetBuckets())

describe("sendComposed", () => {
  it("queues one enveloped message in the current session's name", async () => {
    const target = service()
    await sendComposed({}, target, near)
    expect(target.sent).toHaveLength(1)
    expect(target.sent[0]).toMatchObject({
      sessionID: "ses_near",
      delivery: "queue",
      resume: true,
      metadata: { fromSessionID: "ses_me", fromAgent: "tui", origin: "tui" },
    })
    expect(target.sent[0]?.text).toMatch(/^<session-message from="ses_me" agent="tui"/)
  })

  it("refuses what sessions_send would", async () => {
    const target = service()
    const none = { options: { accept: "none" } }
    await expect(sendComposed({}, target, { ...near, to: "ses_far" })).rejects.toThrow(/same directory/)
    await expect(sendComposed(none, target, near)).rejects.toThrow(/disabled/)
    await expect(sendComposed({}, target, { ...near, to: "ses_me" })).rejects.toThrow(/itself/)
    await expect(sendComposed({}, target, { ...near, message: " " })).rejects.toThrow(/empty/)
    const limited = { options: { rates: { send: { limit: 1 } } } }
    await sendComposed(limited, target, near)
    await expect(sendComposed(limited, target, near)).rejects.toThrow(/rate limited/)
    expect(target.sent).toHaveLength(1)
  })
})

describe("composeWith", () => {
  it.each([undefined, "", "  \n"])("sends nothing for %j", async (answer) => {
    const send = vi.fn()
    await expect(composeWith({ ask: async () => answer, send, failed: vi.fn() })).resolves.toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it("offers the draft again after a failure, and sends once it works", async () => {
    const drafts: string[] = []
    const send = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue(undefined)
    const failed = vi.fn()
    const ask = async (draft: string) => {
      drafts.push(draft)
      return draft || "hello"
    }
    await expect(composeWith({ ask, send, failed })).resolves.toBe(true)
    expect(drafts).toEqual(["", "hello"])
    expect(failed).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(2)
  })
})

describe("composedEntries", () => {
  it("finds a composed message once, whether delivered, waiting or both", async () => {
    const target = service()
    await sendComposed({}, target, near)
    const { text, metadata } = target.sent[0] as Sent
    const delivered = { id: "msg_1", type: "synthetic", text, metadata, time: { created: 5 } }
    const waiting = { id: "msg_1", type: "synthetic", payload: { text, metadata }, timeCreated: 4 }
    const entry = { direction: "out", text: "hello" }
    expect(composedEntries("ses_me", [delivered], [waiting])).toEqual([{ ...entry, time: 5 }])
    expect(composedEntries("ses_me", [], [waiting])).toEqual([{ ...entry, time: 4 }])
    expect(composedEntries("ses_other", [delivered], [waiting])).toEqual([])
  })

  it("leaves tool-sent messages to the tool call that sent them", () => {
    const metadata = { source: "opencode-sessions", fromSessionID: "ses_me" }
    expect(composedEntries("ses_me", [{ id: "m", type: "synthetic", text: "x", metadata }], [])).toEqual([])
  })
})
