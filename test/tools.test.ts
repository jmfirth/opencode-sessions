/**
 * The tools' execute paths against an in-memory stand-in for the OpenCode
 * service. The pure modules have their own tests; these cover how the tools
 * combine them — in particular the destructive and privilege-sensitive paths
 * (delete, start), which must fail closed and must never be exercised against
 * a real service.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { startedMetadata } from "../src/lib/ownership.ts"
import type { SessionLike } from "../src/lib/types.ts"

type Tool = {
  execute: (input: any, context: { sessionID: string; agent: string }) => Promise<{ content: string }>
}

const state = {
  sessions: new Map<string, SessionLike>(),
  active: {} as Record<string, unknown>,
  activeFails: false,
  requests: [] as string[],
  synthetic: [] as Record<string, unknown>[],
  created: [] as Record<string, unknown>[],
  syntheticFails: false,
  modelQueries: [] as string[],
  coldModels: 0,
}

const MODELS = [
  { providerID: "openai", id: "gpt-6.2-sol", variants: [{ id: "low" }, { id: "xhigh" }] },
  { providerID: "claude-agent", id: "opus", variants: [{ id: "high" }] },
]

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

async function fakeService(url: string, init?: RequestInit) {
  const { pathname } = new URL(url)
  const method = init?.method ?? "GET"
  state.requests.push(`${method} ${pathname}`)
  if (pathname === "/api/model") {
    state.modelQueries.push(new URL(url).searchParams.get("location[directory]") ?? "")
    // A directory the service has not loaded yet answers empty at first.
    return json({ data: state.coldModels-- > 0 ? [] : MODELS })
  }
  if (pathname === "/api/session/active")
    return state.activeFails ? json({}, 503) : json({ data: state.active })
  if (pathname === "/api/session" && method === "GET") return json({ data: [...state.sessions.values()] })
  const message = /^\/api\/session\/([^/]+)\/message\/([^/]+)$/.exec(pathname)
  if (message) {
    // A delivered message sits in its recipient's history under the id it was sent with.
    const [, holder, id] = message
    const found = state.synthetic.find((s) => s.sessionID === holder && s.id === id)
    return found ? json({ data: { ...found, type: "synthetic" } }) : json({}, 404)
  }
  const match = /^\/api\/session\/([^/]+)(\/interrupt)?$/.exec(pathname)
  const id = match ? decodeURIComponent(match[1] as string) : undefined
  if (!id || !state.sessions.has(id)) return json({}, 404)
  if (method === "GET") return json({ data: state.sessions.get(id) })
  if (method === "POST" && match?.[2]) return new Response(null, { status: 204 })
  if (method === "DELETE") {
    state.sessions.delete(id)
    return new Response(null, { status: 204 })
  }
  return json({}, 405)
}

const tools = new Map<string, Tool>()
let resetBuckets = () => {}
let workdir = ""

beforeAll(async () => {
  const home = mkdtempSync(path.join(tmpdir(), "messaging-test-"))
  mkdirSync(path.join(home, "opencode"))
  writeFileSync(
    path.join(home, "opencode", "service.json"),
    JSON.stringify({ url: "http://svc", password: "pw" }),
  )
  workdir = mkdtempSync(path.join(tmpdir(), "messaging-work-"))
  vi.stubEnv("XDG_STATE_HOME", home)
  vi.stubGlobal("fetch", vi.fn(fakeService))
  vi.resetModules()
  const plugin = (await import("../src/index.ts")).default
  // The plugin's own instance of the rate module, not one from before resetModules.
  resetBuckets = (await import("../src/lib/rate.ts")).resetBuckets
  await plugin.setup({
    options: { start: true },
    tool: {
      // Keyed as the model sees them: OpenCode prefixes the namespace.
      transform: (
        fn: (draft: { add: (t: Tool & { name: string; options?: { namespace?: string } }) => void }) => void,
      ) => fn({ add: (t) => tools.set(`${t.options?.namespace}_${t.name}`, t) }),
    },
    session: {
      create: async (input: Record<string, unknown>) => {
        state.created.push(input)
        const id = `ses_new${state.created.length}`
        state.sessions.set(id, {
          id,
          location: input.location as SessionLike["location"],
          metadata: input.metadata as SessionLike["metadata"],
        })
        return { id }
      },
      synthetic: async (input: Record<string, unknown>) => {
        if (state.syntheticFails) throw new Error("inbox unavailable")
        state.synthetic.push(input)
      },
    },
  } as never)
})

afterAll(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const me = { sessionID: "ses_me", agent: "build" }
const put = (session: SessionLike) => state.sessions.set(session.id, session)

beforeEach(() => {
  resetBuckets()
  state.sessions.clear()
  state.active = {}
  state.activeFails = false
  state.requests = []
  state.synthetic = []
  state.created = []
  state.syntheticFails = false
  state.modelQueries = []
  state.coldModels = 0
  put({ id: "ses_me", location: { directory: "/w/one" }, model: { providerID: "openai", id: "gpt-6.2-sol" } })
  put({ id: "ses_near", location: { directory: "/w/one" } })
  put({ id: "ses_far", location: { directory: "/w/two" } })
  put({ id: "ses_mine", location: { directory: "/w/two" }, metadata: startedMetadata("ses_me") })
})

const run = (name: string, input: Record<string, unknown>, context = me) =>
  tools.get(name)!.execute(input, context)
const deletes = () => state.requests.filter((r) => r.startsWith("DELETE") || r.endsWith("/interrupt"))

describe("sessions_delete", () => {
  it("deletes an idle session this one started", async () => {
    await expect(run("sessions_delete", { session: "ses_mine" })).resolves.toMatchObject({
      content: expect.stringMatching(/^Deleted ses_mine/),
    })
    expect(state.sessions.has("ses_mine")).toBe(false)
  })

  it("refuses a fork of a session this one started, though the fork carries the stamp", async () => {
    put({ id: "ses_fork", metadata: startedMetadata("ses_me"), fork: { sessionID: "ses_mine" } })
    await expect(run("sessions_delete", { session: "ses_fork" })).rejects.toThrow(
      /not started by this session/,
    )
    expect(deletes()).toEqual([])
  })

  it("refuses when running status cannot be read, rather than deleting blind", async () => {
    state.activeFails = true
    await expect(run("sessions_delete", { session: "ses_mine" })).rejects.toThrow(/cannot tell whether/)
    expect(deletes()).toEqual([])
  })

  it("treats a running subagent as a running session", async () => {
    put({ id: "ses_sub", parentID: "ses_mine" })
    state.active = { ses_sub: { type: "running" } }
    await expect(run("sessions_delete", { session: "ses_mine" })).rejects.toThrow(/one of its subagents is/)
    expect(deletes()).toEqual([])
  })

  it("interrupts, then deletes, with force", async () => {
    state.active = { ses_mine: { type: "running" } }
    await run("sessions_delete", { session: "ses_mine", force: true })
    expect(deletes()).toEqual(["POST /api/session/ses_mine/interrupt", "DELETE /api/session/ses_mine"])
  })
})

describe("sessions_start", () => {
  it("runs the new session on the caller's agent and stamps it", async () => {
    await run("sessions_start", { directory: workdir, message: "go" })
    expect(state.created[0]).toMatchObject({ agent: "build", metadata: startedMetadata("ses_me") })
    expect(state.synthetic).toHaveLength(1)
  })

  it("leaves the model to the directory when none is chosen", async () => {
    await run("sessions_start", { directory: workdir, message: "go" })
    expect(state.created[0]).not.toHaveProperty("model")
    expect(state.modelQueries).toEqual([])
  })

  it("starts on a chosen model and effort, checked against that directory's models", async () => {
    const { content } = await run("sessions_start", {
      directory: workdir,
      message: "go",
      model: "openai/gpt-6.2-sol",
      effort: "xhigh",
    })
    expect(state.created[0]).toMatchObject({
      model: { providerID: "openai", id: "gpt-6.2-sol", variant: "xhigh" },
    })
    expect(state.modelQueries).toEqual([workdir])
    expect(content).toMatch(/with openai\/gpt-6.2-sol#xhigh/)
  })

  it("waits out the empty model list of a directory the service is still loading", async () => {
    state.coldModels = 2
    await run("sessions_start", { directory: workdir, message: "go", model: "opus" })
    expect(state.modelQueries).toHaveLength(3)
    expect(state.created[0]).toMatchObject({ model: { providerID: "claude-agent", id: "opus" } })
  })

  it("applies effort alone to the caller's own model", async () => {
    await run("sessions_start", { directory: workdir, message: "go", effort: "low" })
    expect(state.created[0]).toMatchObject({
      model: { providerID: "openai", id: "gpt-6.2-sol", variant: "low" },
    })
  })

  it("refuses a model or effort the directory does not offer, before creating anything", async () => {
    await expect(run("sessions_start", { directory: workdir, message: "go", model: "nope" })).rejects.toThrow(
      /no model "nope"/,
    )
    await expect(
      run("sessions_start", { directory: workdir, message: "go", model: "opus", effort: "xhigh" }),
    ).rejects.toThrow(/choose one of: high/)
    expect(state.created).toEqual([])
  })

  it("refuses another agent by default, before creating anything", async () => {
    await expect(
      run(
        "sessions_start",
        { directory: workdir, message: "go", agent: "build" },
        { sessionID: "ses_me", agent: "plan" },
      ),
    ).rejects.toThrow(/own agent \(plan\), not build/)
    expect(state.created).toEqual([])
  })

  it("refuses from a started session and from a subagent", async () => {
    await expect(
      run("sessions_start", { directory: workdir, message: "go" }, { sessionID: "ses_mine", agent: "build" }),
    ).rejects.toThrow(/itself started/)
    put({ id: "ses_sub", parentID: "ses_me", location: { directory: "/w/one" } })
    await expect(
      run(
        "sessions_start",
        { directory: workdir, message: "go" },
        { sessionID: "ses_sub", agent: "general" },
      ),
    ).rejects.toThrow(/not available to subagent sessions/)
    expect(state.created).toEqual([])
  })

  it("rate limits starts", async () => {
    for (let i = 0; i < 5; i++) await run("sessions_start", { directory: workdir, message: "go" })
    await expect(run("sessions_start", { directory: workdir, message: "go" })).rejects.toThrow(/rate limited/)
    expect(state.created).toHaveLength(5)
  })

  it("names the session it created when the opening message fails", async () => {
    state.syntheticFails = true
    await expect(run("sessions_start", { directory: workdir, message: "go" })).rejects.toThrow(
      /started ses_new1 .* Do not start another/,
    )
  })

  it("refuses when the caller cannot be identified", async () => {
    await expect(
      run(
        "sessions_start",
        { directory: workdir, message: "go" },
        { sessionID: "ses_ghost", agent: "build" },
      ),
    ).rejects.toThrow(/cannot look up this session/)
    expect(state.created).toEqual([])
  })
})

describe("sessions_send and sessions_read", () => {
  it("refuses an unidentifiable caller instead of skipping the directory check", async () => {
    await expect(
      run("sessions_send", { to: "ses_far", message: "hi" }, { sessionID: "ses_ghost", agent: "build" }),
    ).rejects.toThrow(/cannot look up this session/)
    expect(state.synthetic).toEqual([])
  })

  it("reports an unknown target as not found", async () => {
    await expect(run("sessions_send", { to: "ses_nope", message: "hi" })).rejects.toThrow(
      /no session with id ses_nope/,
    )
  })

  it("reads within the directory but not another project", async () => {
    await expect(run("sessions_read", { session: "ses_far" })).rejects.toThrow(
      /only reads sessions in the same directory/,
    )
  })
})

describe("sessions_broadcast", () => {
  it("delivers once to a recipient named twice", async () => {
    await run("sessions_broadcast", { to: ["ses_near", "ses_near"], message: "hi" })
    expect(state.synthetic.map((s) => s.sessionID)).toEqual(["ses_near"])
  })

  it("reports each recipient's outcome in the lines the TUI threads from", async () => {
    const { content } = await run("sessions_broadcast", {
      to: ["ses_near", "ses_far", "ses_nope"],
      message: "hi",
    })
    expect(content).toMatch(/^ses_near \[.*\] — sent as msg_\w+$/m)
    expect(content).toMatch(/^ses_far — failed: /m)
    expect(content).toMatch(/^ses_nope — no such session$/m)
  })
})

describe("sessions_list", () => {
  it("shows sessions this one started in other directories, without all=true", async () => {
    const { content } = await run("sessions_list", {})
    expect(content).toMatch(/^ses_mine .*started by you/m)
    expect(content).not.toMatch(/ses_far/)
  })
})

describe("replies", () => {
  const near = { sessionID: "ses_near", agent: "build" }
  const send = async (from: string, to: string, message: string, reply_to?: string) => {
    await run("sessions_send", { to, message, reply_to }, { sessionID: from, agent: "build" })
    return state.synthetic.at(-1) as { id: string; text: string; metadata: Record<string, unknown> }
  }

  it("links answers to two parallel questions, in either order", async () => {
    const one = await send("ses_me", "ses_near", "one?")
    const two = await send("ses_me", "ses_near", "two?")
    expect(one.text).toContain(`message-id="${one.id}"`)
    expect(one.text).toContain(`to="ses_me" reply_to="${one.id}"`)
    const second = await send("ses_near", "ses_me", "2", two.id)
    const first = await send("ses_near", "ses_me", "1", one.id)
    expect([second.metadata.replyTo, first.metadata.replyTo]).toEqual([two.id, one.id])
    expect(first.text).toContain(` reply-to="${one.id}">`)
  })

  it("accepts a follow-up to the caller's own message", async () => {
    const one = await send("ses_me", "ses_near", "one?")
    expect((await send("ses_me", "ses_near", "also", one.id)).metadata.replyTo).toBe(one.id)
  })

  it("refuses a message from another conversation, or none at all", async () => {
    put({ id: "ses_third", location: { directory: "/w/one" } })
    const other = await send("ses_third", "ses_near", "private")
    const refusal = /is not a message exchanged with ses_me/
    await expect(send("ses_near", "ses_me", "re", other.id)).rejects.toThrow(refusal)
    await expect(send("ses_near", "ses_me", "re", "msg_nope")).rejects.toThrow(refusal)
    await expect(send("ses_near", "ses_me", "re", "../ses_me")).rejects.toThrow(refusal)
    expect(state.synthetic).toHaveLength(1)
  })

  it("gives each broadcast recipient its own id to answer", async () => {
    put({ id: "ses_third", location: { directory: "/w/one" } })
    await run("sessions_broadcast", { to: ["ses_near", "ses_third"], message: "hi" })
    const [a, b] = state.synthetic as { id: string }[]
    expect(a?.id).not.toBe(b?.id)
    await run("sessions_send", { to: "ses_me", message: "re", reply_to: a?.id }, near)
    await expect(
      run("sessions_send", { to: "ses_me", message: "re", reply_to: b?.id }, near),
    ).rejects.toThrow(/not a message exchanged/)
  })
})
