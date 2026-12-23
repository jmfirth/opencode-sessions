/** Status discovery between server processes, over real sockets. */
import { spawn, type ChildProcess } from "node:child_process"
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { createConnection, createServer, type Server, type Socket } from "node:net"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { assertNotElsewhere, connect, describe as label, type Processes } from "../src/lib/processes.ts"
import { fakeContext } from "./fake-context.ts"

let root = ""
let directory = ""
let open: Processes[] = []
let children: ChildProcess[] = []
let servers: Server[] = []
let held: Socket[] = []

beforeEach(() => {
  // Not os.tmpdir(): on macOS it leaves too little room for a socket path.
  root = mkdtempSync("/tmp/ocs-run-")
  directory = mkdtempSync("/tmp/ocs-dir-")
})

afterEach(async () => {
  for (const child of children) child.kill("SIGKILL")
  for (const socket of held) socket.destroy()
  await Promise.all(open.map((p) => p.close()))
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))))
  for (const dir of [root, directory]) rmSync(dir, { recursive: true, force: true })
  open = []
  children = []
  servers = []
  held = []
})

const join = async (process: string, input: Partial<Parameters<typeof fakeContext>[0]> = {}) => {
  const joined = await connect(fakeContext({ directory, ...input }), root, process)
  open.push(joined)
  return joined
}
const status = async (from: Processes, id = "ses_x") => (await from.statuses([id])).get(id)
const running = new Set(["ses_x"])
const sockets = () => readdirSync(root).filter((name) => name.endsWith(".sock"))

/** Sends raw text to a socket and returns what comes back. */
const raw = (name: string, text: string) =>
  new Promise<string>((resolve) => {
    let received = ""
    const socket = createConnection(path.join(root, name), () => socket.write(text))
    socket.on("data", (chunk) => (received += String(chunk)))
    socket.on("error", () => undefined)
    socket.on("close", () => resolve(received))
  })

/** A listener named like a peer of this directory that behaves badly. */
async function stub(behave: (socket: Socket) => void) {
  const name = (sockets()[0] as string).replace(/-\d+-.*$/, "-1-stub.sock")
  const server = createServer((socket) => {
    socket.on("error", () => undefined)
    held.push(socket)
    behave(socket)
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(path.join(root, name), resolve))
}

describe("statuses", () => {
  it("tells local, remote and unknown apart", async () => {
    const a = await join("aaaa-1")
    const b = await join("bbbb-1", { running })
    expect(await status(a)).toEqual({ kind: "remote", process: "bbbb" })
    expect(await status(b)).toEqual({ kind: "local" })
    expect(await status(a, "ses_idle")).toEqual({ kind: "unknown" })
  })

  it("reports two runs as a conflict", async () => {
    const a = await join("aaaa-1", { running })
    await join("bbbb-1", { running })
    expect(await status(a)).toEqual({ kind: "conflict", count: 2 })
  })

  it("does not take two plugin instances in one process for two runs", async () => {
    const a = await join("aaaa-1", { running })
    await join("aaaa-1", { running })
    expect(await status(a)).toEqual({ kind: "local" })
  })

  it("ignores processes on another database", async () => {
    const a = await join("aaaa-1")
    await join("bbbb-1", { running, data: "other" })
    expect(await status(a)).toEqual({ kind: "unknown" })
  })

  it("answers only for sessions of its own directory", async () => {
    const a = await join("aaaa-1")
    await join("bbbb-1", { running, elsewhere: { ses_x: "/somewhere/else" } })
    expect(await status(a)).toEqual({ kind: "unknown" })
  })

  it("treats a link to the directory as the directory", async () => {
    const link = path.join(root, "link")
    symlinkSync(directory, link)
    const a = await join("aaaa-1", { directory: link })
    await join("bbbb-1", { running })
    expect(await status(a)).toEqual({ kind: "remote", process: "bbbb" })
  })

  it("is unavailable, not idle, when a process hangs", async () => {
    const a = await join("aaaa-1", { running: new Set(["ses_mine"]) })
    await stub(() => undefined)
    expect(await status(a)).toEqual({ kind: "unavailable" })
    expect(await status(a, "ses_mine")).toEqual({ kind: "local" })
  })

  it.each([
    ["another protocol version", '{"version":2}\n'],
    ["malformed JSON", "nope\n"],
    ["an oversized answer", "x".repeat(40_000)],
  ])("is unavailable on %s", async (_, text) => {
    const a = await join("aaaa-1")
    await stub((socket) => socket.once("data", () => socket.end(text)))
    expect(await status(a)).toEqual({ kind: "unavailable" })
  })
})

describe("the endpoint", () => {
  it("is private to the user and removed on close", async () => {
    const a = await join("aaaa-1")
    const [name] = sockets() as [string]
    expect(statSync(path.join(root, name)).mode & 0o777).toBe(0o600)
    await a.close()
    open = []
    expect(sockets()).toEqual([])
  })

  it("refuses a directory others can enter, or a link to one", async () => {
    chmodSync(root, 0o755)
    await expect(join("aaaa-1")).rejects.toThrow(/must be 0700/)
    chmodSync(root, 0o700)
    const link = path.join(directory, "run")
    symlinkSync(root, link)
    await expect(connect(fakeContext({ directory }), link, "aaaa-1")).rejects.toThrow(/not a directory/)
  })

  it("drops oversized and malformed requests, and keeps serving", async () => {
    const a = await join("aaaa-1", { running })
    const [name] = sockets() as [string]
    expect(await raw(name, "x".repeat(40_000))).toBe("")
    expect(await raw(name, "nope\n")).toBe("")
    expect(await raw(name, '{"version":1,"ids":"ses_x"}\n')).toMatch(/unsupported request/)
    expect(await raw(name, '{"version":9,"ids":[]}\n')).toMatch(/unsupported request/)
    expect(await status(a)).toEqual({ kind: "local" })
  })

  it("needs the session API", async () => {
    const { get: _, ...session } = fakeContext({ directory }).session
    await expect(connect({ ...fakeContext({ directory }), session }, root)).rejects.toThrow(/session API/)
  })
})

describe("a separate process", () => {
  it("is seen while it runs and forgotten after a crash", async () => {
    const child = spawn(process.execPath, [
      path.join(import.meta.dirname, "peer-process.ts"),
      root,
      directory,
      "shared",
      "ses_x",
    ])
    children.push(child)
    await new Promise((resolve, reject) => {
      child.stdout.once("data", resolve)
      child.once("exit", () => reject(new Error("the peer process did not start")))
    })
    const a = await join("aaaa-1")
    expect(await status(a)).toMatchObject({ kind: "remote" })
    expect(sockets()).toHaveLength(2)

    const exited = new Promise((resolve) => child.once("exit", resolve))
    child.kill("SIGKILL")
    await exited
    expect(await status(a)).toEqual({ kind: "unknown" })
    expect(sockets()).toHaveLength(1)
  })

  it("leaves alone a file that is not a socket", async () => {
    const a = await join("aaaa-1")
    const name = (sockets()[0] as string).replace(/-\w+\.sock$/, "-file.sock")
    writeFileSync(path.join(root, name), "")
    expect(await status(a)).toEqual({ kind: "unavailable" })
    expect(sockets()).toContain(name)
  })
})

describe("sending", () => {
  it("is refused unless no other process may be running the session", () => {
    expect(() => assertNotElsewhere("ses_x", { kind: "local" })).not.toThrow()
    expect(() => assertNotElsewhere("ses_x", { kind: "unknown" })).not.toThrow()
    expect(() => assertNotElsewhere("ses_x", { kind: "remote", process: "bbbb" })).toThrow(/second run/)
    expect(() => assertNotElsewhere("ses_x", { kind: "conflict", count: 2 })).toThrow(/at once/)
    expect(() => assertNotElsewhere("ses_x", { kind: "unavailable" })).toThrow(/did not answer/)
    expect(() => assertNotElsewhere("ses_x", undefined)).toThrow(/did not answer/)
  })

  it("labels every status", () => {
    expect(label({ kind: "remote", process: "bbbb" })).toBe("running · remote bbbb")
    expect(label({ kind: "unknown" })).toBe("unknown · unbound")
    expect(label(undefined)).toBe("unavailable")
  })
})
