import { describe, expect, it } from "vitest"
import { applyIdentity, DESCRIPTION_CHARS } from "../src/lib/identity.ts"

describe("applyIdentity", () => {
  const current = { name: "backend", description: "REST API" }

  it("keeps omitted fields and clears null ones", () => {
    expect(applyIdentity(current, {})).toEqual(current)
    expect(applyIdentity(current, { description: "Public API" })).toEqual({
      name: "backend",
      description: "Public API",
    })
    expect(applyIdentity(current, { name: null })).toEqual({ description: "REST API" })
    expect(applyIdentity(current, { name: null, description: null })).toEqual({})
  })

  it("stores names in lower case, up to 32 characters", () => {
    expect(applyIdentity({}, { name: "Back-End_2" }).name).toBe("back-end_2")
    expect(applyIdentity({}, { name: "a".repeat(32) }).name).toHaveLength(32)
  })

  it.each(["", " ", "a b", "@backend", "2fast", "-x", "a\n", "a\u0000", "café", "a".repeat(33), 7])(
    "refuses the name %j",
    (name) => {
      expect(() => applyIdentity(current, { name: name as string })).toThrow(/invalid name/)
    },
  )

  it("bounds the description to one line of plain text", () => {
    expect(applyIdentity({}, { description: "x".repeat(DESCRIPTION_CHARS) }).description).toHaveLength(
      DESCRIPTION_CHARS,
    )
    for (const bad of ["", "  ", "a\nb", "a\u0007b", "a\u2028b", "x".repeat(DESCRIPTION_CHARS + 1), 7])
      expect(() => applyIdentity(current, { description: bad as string })).toThrow(/invalid description/)
  })

  it("applies nothing when one of two fields is invalid", () => {
    expect(() => applyIdentity(current, { name: "ok", description: "a\nb" })).toThrow(/invalid description/)
  })
})
