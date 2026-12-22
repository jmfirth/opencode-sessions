import { describe, expect, it } from "vitest"
import { scanAll, serial } from "../src/lib/store.ts"
import { memoryStorage } from "./storage.ts"

describe("scanAll", () => {
  it("follows every page and strips the prefix", async () => {
    const storage = memoryStorage()
    for (const id of ["a", "b", "c", "d", "e"]) await storage.set(`x:${id}`, id)
    await storage.set("y:other", "no")
    expect([...(await scanAll(storage, "x:")).entries()].map(([k]) => k)).toEqual(["a", "b", "c", "d", "e"])
  })
})

describe("serial", () => {
  it("never overlaps tasks, and a failure does not block the next", async () => {
    const run = serial()
    const order: string[] = []
    const failing = run(async () => {
      order.push("start")
      await new Promise((resolve) => setTimeout(resolve, 5))
      order.push("end")
      throw new Error("no")
    })
    const next = run(async () => order.push("next"))
    await expect(failing).rejects.toThrow("no")
    await next
    expect(order).toEqual(["start", "end", "next"])
  })
})
