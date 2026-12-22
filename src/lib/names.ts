/**
 * The model-facing names this plugin registers, in one place.
 *
 * Every tool lives in the `sessions` tool namespace. OpenCode composes a
 * namespaced tool's id as `<namespace>_<name>` (and exposes it to code mode as
 * `tools.<namespace>.<name>`), so the model sees `sessions_send` and friends.
 * Owning a namespace keeps this plugin out of the flat id space shared with
 * core's bare verbs (`read`, `shell`, `subagent`, ...) and every other plugin;
 * core files its own extras under `opencode`, e.g. `opencode_session_move`.
 *
 * Permission actions reuse the tool ids so a rule reads the same as the tool it
 * governs — except that send and broadcast share `sessions_send`, because
 * denying one sending verb must deny both (see README, Permissions).
 */
export const NAMESPACE = "sessions"

export const TOOL = {
  list: "list",
  read: "read",
  send: "send",
  broadcast: "broadcast",
  watch: "watch",
  unwatch: "unwatch",
  start: "start",
  delete: "delete",
} as const

export type ToolName = (typeof TOOL)[keyof typeof TOOL]

/** The id OpenCode gives a tool registered under this plugin's namespace. */
export const toolID = (name: ToolName) => `${NAMESPACE}_${name}`

export const PERMISSION = {
  read: toolID(TOOL.read),
  send: toolID(TOOL.send),
  start: toolID(TOOL.start),
  delete: toolID(TOOL.delete),
} as const

/**
 * Names the single-recipient send tool has had. Tool calls stay in durable
 * session history, so thread derivation must recognise every one of them.
 */
export const SEND_TOOL_IDS = ["peer_send", "session_message_send", toolID(TOOL.send)]

/** Broadcast tool ids, past and present; only explicit `to` lists are threadable. */
export const BROADCAST_TOOL_IDS = ["peer_broadcast", "session_message_broadcast", toolID(TOOL.broadcast)]

/** This plugin's id, as OpenCode and its config know it. */
export const PLUGIN = "opencode-sessions"

/** The key this plugin owns inside OpenCode's opaque session metadata. */
export const METADATA_KEY = PLUGIN

/**
 * Keys earlier versions wrote. Metadata is durable, so a session started
 * before the rename must still read as started by its starter.
 */
export const LEGACY_METADATA_KEYS = ["opencode-messaging"]
