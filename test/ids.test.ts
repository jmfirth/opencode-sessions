import { expect, it } from "vitest"
import { messageID } from "../src/lib/ids.ts"

it("makes ids in OpenCode's format that sort by creation", () => {
  const ids = [messageID(1_797_927_700_520), messageID(1_797_927_700_520), messageID(1_797_927_700_521)]
  for (const id of ids) expect(id).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  expect(ids.toSorted()).toEqual(ids)
})
