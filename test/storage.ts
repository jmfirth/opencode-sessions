import type { Storage } from "../src/lib/store.ts"

/** In-memory plugin storage that pages like the real one, two entries at a time. */
export function memoryStorage(): Storage & { readonly records: Map<string, unknown> } {
  const records = new Map<string, unknown>()
  return {
    records,
    get: async (key) => records.get(key),
    set: async (key, value) => void records.set(key, value),
    remove: async (key) => void records.delete(key),
    scan: async ({ prefix, after, limit = 2 }) => {
      const keys = [...records.keys()].filter((k) => k.startsWith(prefix) && k > (after ?? "")).toSorted()
      const page = keys.slice(0, limit)
      return {
        entries: page.map((key) => ({ key, value: records.get(key) })),
        ...(keys.length > limit ? { next: page.at(-1) as string } : {}),
      }
    },
  }
}
