import type { ProcessContext } from "../src/lib/processes.ts"

/** A plugin context whose `wait` stays pending for `running`, as OpenCode's does. */
export function fakeContext(input: {
  directory: string
  data?: string
  running?: Set<string>
  elsewhere?: Record<string, string>
}): ProcessContext {
  const keys = new Set([`data:${input.data ?? "shared"}`])
  return {
    location: { directory: input.directory },
    session: {
      get: async ({ sessionID }) => ({
        id: sessionID,
        location: { directory: input.elsewhere?.[sessionID] ?? input.directory },
      }),
      wait: ({ sessionID }) =>
        input.running?.has(sessionID) ? new Promise(() => undefined) : Promise.resolve(),
    },
    storage: {
      set: async (key) => void keys.add(key),
      scan: async () => ({ entries: [...keys].map((key) => ({ key })) }),
    },
  }
}
