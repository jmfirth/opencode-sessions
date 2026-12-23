import { describe, expect, it } from "vitest"
import { startedMetadata } from "../src/lib/ownership.ts"
import { assertDeliverable, assertReadable, policy } from "../src/lib/policy.ts"
import type { SessionLike } from "../src/lib/types.ts"

const here: SessionLike = { id: "ses_self", location: { directory: "/w/one" } }
const near: SessionLike = { id: "ses_near", location: { directory: "/w/one" } }
const far: SessionLike = { id: "ses_far", location: { directory: "/w/two" } }

describe("policy", () => {
  it("defaults to same-directory, fanout 10, session start disabled, same agent, no nesting", () => {
    const defaults = {
      accept: "same-directory",
      start: false,
      agents: "same",
      nested: false,
      fanout: 10,
      multiServe: false,
    }
    expect(policy({})).toEqual(defaults)
    expect(policy({ options: {} })).toEqual(defaults)
  })

  it("only widens agents and nesting on an explicit value", () => {
    expect(policy({ options: { agents: "any", nested: true } })).toMatchObject({
      agents: "any",
      nested: true,
    })
    expect(policy({ options: { agents: "all", nested: "yes" } })).toMatchObject({
      agents: "same",
      nested: false,
      multiServe: false,
    })
  })

  it("accepts the three known accept values", () => {
    expect(policy({ options: { accept: "any" } }).accept).toBe("any")
    expect(policy({ options: { accept: "none" } }).accept).toBe("none")
    expect(policy({ options: { accept: "same-directory" } }).accept).toBe("same-directory")
  })

  it("falls back to same-directory for an unknown accept value", () => {
    expect(policy({ options: { accept: "everyone" } }).accept).toBe("same-directory")
    expect(policy({ options: { accept: 7 } }).accept).toBe("same-directory")
  })

  it("only enables session start on an explicit true", () => {
    expect(policy({ options: { start: false } }).start).toBe(false)
    expect(policy({ options: { start: true } }).start).toBe(true)
    expect(policy({ options: { start: "yes" } }).start).toBe(false)
  })

  it("floors fanout at 1 and to an integer, ignoring non-numbers", () => {
    expect(policy({ options: { fanout: 3 } }).fanout).toBe(3)
    expect(policy({ options: { fanout: 3.9 } }).fanout).toBe(3)
    expect(policy({ options: { fanout: 0 } }).fanout).toBe(1)
    expect(policy({ options: { fanout: -5 } }).fanout).toBe(1)
    expect(policy({ options: { fanout: "8" } }).fanout).toBe(10)
    expect(policy({ options: { fanout: Number.POSITIVE_INFINITY } }).fanout).toBe(10)
  })
})

describe("assertDeliverable", () => {
  it("allows a same-directory peer by default", () => {
    expect(() => assertDeliverable({}, here, near)).not.toThrow()
  })

  it("rejects a cross-directory peer by default", () => {
    expect(() => assertDeliverable({}, here, far)).toThrow(/only messages sessions in the same directory/)
    expect(() => assertDeliverable({}, here, far)).toThrow(/ses_far works in \/w\/two/)
  })

  it("allows a cross-directory peer when accept is any", () => {
    expect(() => assertDeliverable({ options: { accept: "any" } }, here, far)).not.toThrow()
  })

  it("rejects everything when accept is none", () => {
    const ctx = { options: { accept: "none" } }
    expect(() => assertDeliverable(ctx, here, near)).toThrow(/cross-session messaging is disabled/)
    expect(() => assertDeliverable(ctx, here, far)).toThrow(/cross-session messaging is disabled/)
  })

  // Fail closed: an unknown sender directory used to skip the check entirely.
  it("refuses when the sender's own directory is unknown", () => {
    expect(() => assertDeliverable({}, { id: "ses_self" }, far)).toThrow(
      /cannot determine this session's directory/,
    )
    expect(() => assertDeliverable({}, { id: "ses_self" }, near)).toThrow(/cannot determine/)
    expect(() => assertDeliverable({ options: { accept: "any" } }, { id: "ses_self" }, far)).not.toThrow()
  })

  it("names 'another directory' when the target has none", () => {
    expect(() => assertDeliverable({}, here, { id: "ses_x" })).toThrow(/ses_x works in another directory/)
  })

  // A session started in another directory must be able to report back to its
  // starter, and the starter to reach it, under the default accept.
  it("lets a started session and its starter message each other across directories", () => {
    const started: SessionLike = {
      id: "ses_child",
      location: { directory: "/w/two" },
      metadata: startedMetadata(here.id),
    }
    expect(() => assertDeliverable({}, here, started)).not.toThrow()
    expect(() => assertDeliverable({}, started, here)).not.toThrow()
  })

  it("does not extend that to sessions started by someone else", () => {
    const stranger: SessionLike = {
      id: "ses_x",
      location: { directory: "/w/two" },
      metadata: startedMetadata("ses_other"),
    }
    expect(() => assertDeliverable({}, here, stranger)).toThrow(/outside this session's/)
  })

  it("still refuses a started session when accept is none", () => {
    const started: SessionLike = {
      id: "ses_child",
      location: { directory: "/w/two" },
      metadata: startedMetadata(here.id),
    }
    expect(() => assertDeliverable({ options: { accept: "none" } }, here, started)).toThrow(/disabled/)
  })

  it("does not let a fork of a started session borrow the starter exception", () => {
    const fork: SessionLike = {
      id: "ses_fork",
      location: { directory: "/w/two" },
      metadata: startedMetadata(here.id),
      fork: { sessionID: "ses_child" },
    }
    expect(() => assertDeliverable({}, here, fork)).toThrow(/outside this session's/)
  })
})

describe("assertReadable", () => {
  it("reads within the directory, and refuses another by default", () => {
    expect(() => assertReadable({}, here, near)).not.toThrow()
    expect(() => assertReadable({}, here, far)).toThrow(/only reads sessions in the same directory/)
  })

  it("reads anywhere with accept any, and a started session anywhere", () => {
    expect(() => assertReadable({ options: { accept: "any" } }, here, far)).not.toThrow()
    const started: SessionLike = {
      id: "ses_c",
      location: { directory: "/w/two" },
      metadata: startedMetadata(here.id),
    }
    expect(() => assertReadable({}, here, started)).not.toThrow()
  })

  // accept "none" turns off messaging; reading stays scoped like the default.
  it("keeps reading same-directory sessions when accept is none", () => {
    const ctx = { options: { accept: "none" } }
    expect(() => assertReadable(ctx, here, near)).not.toThrow()
    expect(() => assertReadable(ctx, here, far)).toThrow(/same directory/)
  })

  it("refuses when the reader's directory is unknown", () => {
    expect(() => assertReadable({}, { id: "ses_self" }, near)).toThrow(/cannot determine/)
  })
})
