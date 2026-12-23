/**
 * A private, same-user transport between OpenCode server processes.
 *
 * Each plugin instance listens on its own Unix socket in one directory only
 * this user can enter, and peers find each other by listing that directory: no
 * ports, no passwords and no central process. The trust boundary is the user
 * account. File permissions keep other users out, not other code this user runs.
 *
 * One JSON line each way per connection, with size, time and concurrency caps.
 */
import { chmod, lstat, mkdir } from "node:fs/promises"
import { createConnection, createServer, type Socket } from "node:net"

const MAX_BYTES = 32_768
const MAX_CONNECTIONS = 32
/** Longest socket path macOS accepts; Linux allows a few more. */
const MAX_PATH = 103

/**
 * "gone": nothing listens there any more. "silent": something may, but it gave
 * no usable answer, so nothing can be concluded about what it is running.
 */
export type Reply = { readonly value: unknown } | "gone" | "silent"

/** Creates `directory` if needed, and throws unless it is ours alone. */
export async function privateDirectory(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const info = await lstat(directory)
  if (!info.isDirectory()) throw new Error(`${directory} is not a directory`)
  if (info.uid !== process.getuid?.()) throw new Error(`${directory} belongs to another user`)
  if (info.mode & 0o077) throw new Error(`${directory} is accessible to other users; its mode must be 0700`)
}

/** Serves `handle` on a socket at `path`. The returned function stops it and removes the socket. */
export async function listen(path: string, handle: (request: unknown) => Promise<unknown>) {
  if (Buffer.byteLength(path) > MAX_PATH) throw new Error(`the socket path is too long: ${path}`)
  const open = new Set<Socket>()
  const server = createServer((socket) => {
    let received = ""
    open.add(socket)
    socket.on("close", () => open.delete(socket))
    socket.setEncoding("utf8")
    socket.setTimeout(5_000, () => socket.destroy())
    socket.on("error", () => socket.destroy())
    socket.on("data", (chunk: string) => {
      received += chunk
      if (Buffer.byteLength(received) > MAX_BYTES) return void socket.destroy()
      const end = received.indexOf("\n")
      if (end < 0) return
      socket.removeAllListeners("data")
      // A failed request is dropped, which the caller sees as "silent".
      void Promise.resolve()
        .then(() => handle(JSON.parse(received.slice(0, end))))
        .then(
          (answer) => socket.end(`${JSON.stringify(answer)}\n`),
          () => socket.destroy(),
        )
    })
  })
  server.maxConnections = MAX_CONNECTIONS
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(path, resolve)
  })
  // Never the reason the process stays alive.
  server.unref()
  await chmod(path, 0o600)
  // Closing a server also unlinks the socket it created.
  return () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve())
      // It would otherwise wait for a peer that hangs.
      for (const socket of open) socket.destroy()
    })
}

/** Sends one request to the socket at `path`. Never throws. */
export async function ask(path: string, request: unknown, timeout: number): Promise<Reply> {
  const info = await lstat(path).catch(() => undefined)
  if (!info) return "gone"
  if (!info.isSocket() || info.uid !== process.getuid?.()) return "silent"
  return new Promise((resolve) => {
    let received = ""
    const socket = createConnection(path)
    const finish = (reply: Reply) => {
      clearTimeout(timer)
      socket.destroy()
      resolve(reply)
    }
    const timer = setTimeout(() => finish("silent"), timeout)
    socket.setEncoding("utf8")
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`))
    socket.on("error", (error: { code?: string }) =>
      finish(error.code === "ECONNREFUSED" || error.code === "ENOENT" ? "gone" : "silent"),
    )
    socket.on("close", () => finish("silent"))
    socket.on("data", (chunk: string) => {
      received += chunk
      if (Buffer.byteLength(received) > MAX_BYTES) return finish("silent")
      const end = received.indexOf("\n")
      if (end < 0) return
      try {
        finish({ value: JSON.parse(received.slice(0, end)) })
      } catch {
        finish("silent")
      }
    })
  })
}
