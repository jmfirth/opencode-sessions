/**
 * End-to-end smoke test against the running OpenCode service.
 *
 * Unit tests cover the pure modules; this covers the parts that can only be
 * wrong in the real world — that the service registration file is where we
 * think it is, that its two undocumented read endpoints still return the
 * shapes we parse, and that both plugin halves register the surface a user
 * expects. It spends no model tokens: tools are invoked directly with a stub
 * context, so the only work the daemon does is answer two GETs.
 *
 * Run it after upgrading OpenCode — a shape change in `/api/session` or
 * `/api/session/active` is exactly the kind of break that unit tests cannot
 * see and that shows up as a plugin that quietly lists nothing.
 */
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import process from "node:process"

const repo = path.resolve(import.meta.dirname, "..")
const service = path.join(
  process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state"),
  "opencode",
  "service.json",
)

let failures = 0

async function check(name: string, run: () => unknown | Promise<unknown>) {
  try {
    const detail = await run()
    console.log(`  ok    ${name}${detail ? ` — ${detail}` : ""}`)
  } catch (error) {
    failures++
    console.log(`  FAIL  ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

console.log(`smoke: ${repo}\n`)

// --- the service, as the plugin actually reaches it -------------------------

console.log("service")

const registration = await (async () => {
  const raw = JSON.parse(readFileSync(service, "utf8"))
  assert(typeof raw.url === "string" && raw.url.startsWith("http"), "no url in service.json")
  assert(typeof raw.password === "string", "no password in service.json")
  return raw as { url: string; password: string; version?: string; pid?: number }
})().catch((error) => {
  console.log(`  FAIL  ${service} — ${error.message}`)
  console.log("\nIs the OpenCode service running? `opencode service start`, then re-run.")
  process.exit(1)
})

const get = async (route: string) => {
  const response = await fetch(`${registration.url}${route}`, {
    headers: {
      authorization: `Basic ${Buffer.from(`opencode:${registration.password}`).toString("base64")}`,
    },
  })
  assert(response.ok, `${route} returned ${response.status}`)
  return response.json()
}

await check("service.json is readable", () => `${registration.version ?? "?"} pid ${registration.pid ?? "?"}`)

let allSessions: { id: string; location?: { directory?: string } }[] = []

await check("GET /api/session returns { data: [...] }", async () => {
  const body = await get("/api/session")
  assert(Array.isArray(body.data), "expected body.data to be an array")
  assert(
    body.data.length === 0 || typeof body.data[0].id === "string",
    "sessions are missing the id field this plugin addresses them by",
  )
  allSessions = body.data
  return `${allSessions.length} sessions`
})

await check("GET /api/session/active returns { data: {...} }", async () => {
  const body = await get("/api/session/active")
  assert(body.data && typeof body.data === "object" && !Array.isArray(body.data), "expected a keyed object")
  return `${Object.keys(body.data).length} running`
})

// --- how the service actually loaded the plugin ----------------------------
//
// OpenCode 2 loads a package plugin through its `./server` (and `./tui`)
// exports, and plugin options only arrive through that package's entry in the
// config's `plugins` list. A package without `./server` is dropped silently,
// and options under any other key are discarded — both looked like a working
// install until a model tried to use a tool. So ask the service.

console.log("\nloaded plugin")

const location = process.env.SMOKE_DIRECTORY ?? process.cwd()

await check("package.json exports ./server and ./tui", () => {
  const exports = JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8")).exports ?? {}
  assert(
    exports["./server"],
    "no ./server export — OpenCode 2 finds no server entrypoint and drops the plugin",
  )
  assert(exports["./tui"], "no ./tui export — the /messages view will not load")
})

await check(`the service has opencode-sessions active at ${location}`, async () => {
  const body = await get(`/api/plugin?location%5Bdirectory%5D=${encodeURIComponent(location)}`)
  const entry = (body.data ?? []).find((p: { id: string }) => p.id === "opencode-sessions")
  assert(entry, "not loaded — add it to the `plugins` list in your OpenCode config (see README)")
  assert(entry.state?.status === "active", `status is ${JSON.stringify(entry.state)}`)
  assert(entry.features?.server && entry.features?.tui, `features are ${JSON.stringify(entry.features)}`)
  return `${entry.source?.type} ${entry.source?.path ?? entry.source?.package ?? ""}`.trim()
})

// --- the server half --------------------------------------------------------

console.log("\nserver plugin")

// Read-only, enforced. The plugin reaches the service through the global
// fetch; refusing every non-GET here means no check below can interrupt or
// delete a real session, even if the guard it exercises regresses.
const realFetch = globalThis.fetch
const mutations: string[] = []
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
  if (method !== "GET") {
    mutations.push(`${method} ${String(input instanceof Request ? input.url : input)}`)
    throw new Error(`smoke is read-only: refused ${method}`)
  }
  return realFetch(input, init)
}) as typeof fetch

interface Registered {
  name: string
  description: string
  options?: { permission?: string; namespace?: string; codemode?: boolean }
  execute: (input: any, context: { sessionID: string; agent: string }) => Promise<{ content: string }>
}

const plugin = (await import(path.join(repo, "src", "index.ts"))).default

/** Registers the plugin against a stub host, keyed by the id OpenCode would give each tool. */
async function register(options: Record<string, unknown>) {
  const tools = new Map<string, Registered>()
  await plugin.setup({
    options,
    tool: {
      transform: (fn: (draft: { add: (t: Registered) => void }) => void) =>
        fn({
          add: (t) =>
            tools.set(
              t.options?.namespace ? `${t.options.namespace.replaceAll(".", "_")}_${t.name}` : t.name,
              t,
            ),
        }),
    },
    session: {
      create: async () => ({ id: "ses_stub" }),
      synthetic: async () => undefined,
      wait: async () => undefined,
    },
  })
  return tools
}

const tools = await register({ start: true })
const MESSAGING = [
  "sessions_list",
  "sessions_read",
  "sessions_send",
  "sessions_broadcast",
  "sessions_watch",
  "sessions_unwatch",
]
const LIFECYCLE = ["sessions_start", "sessions_delete"]

await check("setup() registers every tool under the sessions namespace", () => {
  for (const name of [...MESSAGING, ...LIFECYCLE]) assert(tools.has(name), `${name} was not registered`)
  for (const [name, tool] of tools) {
    assert(tool.options?.namespace === "sessions", `${name} is outside the sessions namespace`)
    assert(tool.options?.codemode === false, `${name} should be a direct tool, not code mode`)
  }
  return [...tools.keys()].join(", ")
})

await check("start and delete are absent by default", async () => {
  const defaults = await register({})
  for (const name of MESSAGING) assert(defaults.has(name), `${name} missing without options`)
  for (const name of LIFECYCLE) assert(!defaults.has(name), `${name} was registered without start=true`)
})

// Both send verbs share one action so denying it cannot be routed around by
// reaching for whichever verb was left enabled — the bug that caused a real
// broadcast loop during development.
await check("each tool declares the right permission action", () => {
  const expected: Record<string, string | undefined> = {
    sessions_list: undefined,
    sessions_read: "sessions_read",
    sessions_send: "sessions_send",
    sessions_broadcast: "sessions_send",
    sessions_watch: "sessions_read",
    sessions_unwatch: undefined,
    sessions_start: "sessions_start",
    sessions_delete: "sessions_delete",
  }
  for (const [name, action] of Object.entries(expected))
    assert(
      tools.get(name)?.options?.permission === action,
      `${name} declares ${tools.get(name)?.options?.permission ?? "no"} permission, expected ${action ?? "none"}`,
    )
})

// sessions_list from the perspective of a real session, so the caller lookup,
// the paged session list, the directory filter and the formatting all run for
// real — once scoped to the caller's directory, once across all of them.
const ROW = /^ses_\S+ {2}\[[^\]]+ · [^\]]+ · [^\]]+\] \(/
for (const all of [false, true])
  await check(`sessions_list${all ? " all=true" : ""} executes against the live service`, async () => {
    const self = allSessions[0]
    if (!self) return "skipped — no sessions"
    const result = await tools.get("sessions_list")!.execute({ all }, { sessionID: self.id, agent: "build" })
    assert(typeof result.content === "string" && result.content.length > 0, "empty result")
    assert(!("output" in result), "tools must return content only — output without a schema is rejected")
    const rows = result.content.split("\n").filter((line: string) => line.startsWith("ses_"))
    for (const row of rows) assert(ROW.test(row), `unexpected row format: ${row}`)
    return `${rows.length} sessions`
  })

const refuses = (name: string, input: Record<string, unknown>) =>
  check(`${name} refuses to target the calling session`, async () => {
    await tools
      .get(name)!
      .execute(input, { sessionID: "ses_self", agent: "build" })
      .then(
        () => {
          throw new Error("expected a refusal")
        },
        () => undefined,
      )
  })

// Reaching everyone has to be a decision, not the default of a forgotten `to`.
await check("sessions_broadcast refuses without `to` or all=true", async () => {
  await tools
    .get("sessions_broadcast")!
    .execute({ message: "hi" }, { sessionID: "ses_self", agent: "build" })
    .then(
      () => {
        throw new Error("broadcast went out with no recipients named")
      },
      (error: Error) => assert(/needs recipients/.test(error.message), error.message),
    )
})

await refuses("sessions_read", { session: "ses_self" })
await refuses("sessions_send", { to: "ses_self", message: "hi" })
await refuses("sessions_delete", { session: "ses_self" })

// Ownership is checked against the live session's metadata, so this exercises
// the real GET: a session this caller did not start must be refused. The fetch
// guard above makes the DELETE impossible even if the check ever regresses.
await check("sessions_delete refuses a session the caller did not start", async () => {
  const victim = allSessions[0]
  if (!victim) return "skipped — no sessions"
  await tools
    .get("sessions_delete")!
    .execute({ session: victim.id }, { sessionID: "ses_not_the_starter", agent: "build" })
    .then(
      () => {
        throw new Error(`deleted ${victim.id}!`)
      },
      (error: Error) => assert(/not started by this session/.test(error.message), error.message),
    )
  return `kept ${victim.id}`
})

await check("no check attempted to change the service", () =>
  assert(mutations.length === 0, `attempted: ${mutations.join(", ")}`),
)

// The TUI half is JSX, which node's type stripping cannot load; its
// registration is asserted in test/tui.test.ts under vitest instead.

console.log(failures === 0 ? "\npassed" : `\n${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
