/**
 * Message ids in OpenCode's own format, chosen before the message is sent.
 *
 * The service accepts a caller-supplied id for an inbox message and keeps it
 * when the message reaches the recipient's history. Choosing it here is what
 * lets the envelope tell the recipient which id to reply to: the id the
 * service would assign is only known once the text is already sent.
 */
import { randomBytes } from "node:crypto"

const CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
let last = 0
let counter = 0

/** `msg_`, 48 bits of time and a per-millisecond counter so ids sort by creation, then 14 random characters. */
export function messageID(now: number = Date.now()) {
  if (now !== last) {
    last = now
    counter = 0
  }
  const time = (BigInt(now) * 0x1000n + BigInt(++counter)) & 0xffff_ffff_ffffn
  const random = [...randomBytes(14)].map((byte) => CHARS[byte % CHARS.length]).join("")
  return `msg_${time.toString(16).padStart(12, "0")}${random}`
}
