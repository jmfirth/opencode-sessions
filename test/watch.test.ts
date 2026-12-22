import { beforeEach, describe, expect, it, vi } from "vitest"
import type { SessionLike } from "../src/lib/types.ts"
import { watches, type Service } from "../src/lib/watch.ts"

const target: SessionLike = { id: "ses_b", location: { directory: "/w/one" } }

function setup(overrides: Partial<Service> = {}) {
  const settle: (() => void)[] = []
  const notify = vi.fn(async (_watcher: string, _notice: { text: string }) => undefined)
  const service: Service = {
    running: async () => true,
    wait: () => new Promise<void>((resolve) => settle.push(resolve)),
    find: async () => ({ ...target, outcome: "succeeded", time: { idle: Date.now() + 1000 } }),
    notify,
    ...overrides,
  }
  return {
    watching: watches(service),
    settle: () => settle.forEach((done) => done()),
    settled: settle,
    notify,
  }
}

const flush = () => vi.advanceTimersByTimeAsync(2_000)

describe("watches", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    return () => vi.useRealTimers()
  })

  it("fires when the run ends between the status check and the wait", async () => {
    const { watching, notify } = setup({ wait: async () => undefined })
    await watching.add("ses_a", target)
    await flush()
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it("gives one notice for one run, however often it was asked for", async () => {
    const { watching, settle, settled, notify } = setup()
    const ids = await Promise.all([watching.add("ses_a", target), watching.add("ses_a", target)])
    expect(ids[0]).toBe(ids[1])
    expect(settled).toHaveLength(1)
    settle()
    await flush()
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it("stays silent once cancelled or unloaded", async () => {
    const { watching, settle, notify } = setup()
    const id = await watching.add("ses_a", target)
    expect(watching.remove("ses_other", id as string)).toBe(false)
    expect(watching.remove("ses_a", id as string)).toBe(true)
    await watching.add("ses_a", target)
    watching.clear()
    settle()
    await flush()
    expect(notify).not.toHaveBeenCalled()
  })

  it("reports a deleted target, whether the wait fails or resolves", async () => {
    for (const wait of [async () => undefined, async () => Promise.reject(new Error("gone"))]) {
      const { watching, notify } = setup({ wait, find: async () => undefined })
      await watching.add("ses_a", target)
      await flush()
      expect(notify.mock.calls[0]?.[1].text).toContain('ended="deleted"')
    }
  })

  it("waits for this run's outcome instead of reporting the previous one", async () => {
    let reads = 0
    const find = async (): Promise<SessionLike> =>
      ++reads < 3
        ? { ...target, outcome: "succeeded", time: { idle: 1 } }
        : { ...target, outcome: "interrupted", time: { idle: Date.now() } }
    const { watching, notify } = setup({ wait: async () => undefined, find })
    await watching.add("ses_a", target)
    await flush()
    expect(notify.mock.calls[0]?.[1].text).toContain('ended="interrupted"')
  })

  it("still tells the watcher when the outcome is never recorded or cannot be read", async () => {
    for (const find of [async () => target, async () => Promise.reject(new Error("503"))]) {
      const { watching, notify } = setup({ wait: async () => undefined, find })
      await watching.add("ses_a", target)
      await flush()
      expect(notify.mock.calls[0]?.[1].text).toContain('ended="ended"')
    }
  })

  it("survives a watcher that no longer exists", async () => {
    const notify = vi.fn(async () => Promise.reject(new Error("no such session")))
    const { watching } = setup({ wait: async () => undefined, notify })
    await watching.add("ses_a", target)
    await flush()
    expect(notify).toHaveBeenCalledTimes(1)
  })
})
