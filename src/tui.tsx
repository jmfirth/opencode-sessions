/**
 * opencode-sessions (TUI) — see and read cross-session conversations.
 *
 * Pairs with the server plugin at ./index.ts, which provides the sessions_*
 * tools (sessions_list, sessions_read, sessions_send, ...). This half adds:
 *
 *   /messages         pick a peer, then read that isolated two-way thread
 *                     (/peers is an alias — it answers "who could I talk to")
 *                     and write to the peer from it (see lib/compose.ts)
 *   Messages sidebar  compact per-peer summary for the current session
 *
 * Everything is derived live from the current session's own messages —
 * inbound ones are synthetic messages tagged with this plugin's
 * metadata.source, outbound ones are completed sessions_send and
 * sessions_broadcast tool calls. Messages written here are read back from the
 * peer that received them. Nothing extra is stored.
 */
import { createMemo, createResource, createSignal, For, Index, onCleanup, Show } from "solid-js"
import type { Plugin } from "@opencode-ai/plugin/tui"
import { COMPOSE_RPC, composedEntries, composeWith } from "./lib/compose.ts"
import { basename, where } from "./lib/format.ts"
import { fetchHistory, merge, type ListPage } from "./lib/history.ts"
import { threads } from "./lib/threads.ts"
import type { SessionLike } from "./lib/types.ts"

type Context = Plugin.Context

const clock = (time: number) =>
  time ? new Date(time).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : ""

/** The session's full history, paged from the service; empty if the service is unreachable. */
const history = (context: Context, sessionID: string) =>
  fetchHistory(context.client.message.list as unknown as ListPage, sessionID).catch(() => [])

/**
 * Threads for a session, reactive to the live cache: fetched history with the
 * TUI's recent-window cache merged over it (see lib/history.ts for why both).
 */
function useConversations(context: Context, sessionID: () => string) {
  const [fetched] = createResource(sessionID, (id) => history(context, id))
  return createMemo(() =>
    threads(merge(fetched() ?? [], context.data.session.message.list(sessionID()) ?? [])),
  )
}

const lookups = new Map<string, Promise<SessionLike | undefined>>()

/**
 * Sessions the TUI cache does not hold, fetched once by id and remembered, so
 * re-rendering a row never costs another request. A failed lookup is
 * forgotten, so it is retried next time rather than cached as unknown.
 */
function lookup(context: Context, sessionID: string): Promise<SessionLike | undefined> {
  const cached = lookups.get(sessionID)
  if (cached) return cached
  const pending = (context.client.session.get({ sessionID }) as Promise<SessionLike | { data?: SessionLike }>)
    .then((body) => ("data" in body && body.data ? body.data : (body as SessionLike)))
    .catch(() => {
      lookups.delete(sessionID)
      return undefined
    })
  lookups.set(sessionID, pending)
  return pending
}

/** Human label for a peer session, falling back to the raw id when unknown. */
function label(context: Context, peerID: string, fetched?: SessionLike) {
  // The TUI cache only holds sessions it has loaded; the caller may pass one
  // fetched from the service for the rest.
  const session =
    context.data.session.get(peerID) ??
    (context.data.session.list() ?? []).find((s) => s.id === peerID) ??
    fetched
  if (!session) return peerID
  const place = where(session)
  return session.title ? `${place} — ${session.title}` : place
}

/** Rows the thread's scroll area may use: OpenCode's own dialogs take 60% of the terminal. */
const viewport = (rows: number) => Math.max(3, Math.floor(rows * 0.6) - 6)

/** The terminal height as a signal, so the view re-fits when the window is resized. */
function useTerminalRows(context: Context) {
  const renderer = context.renderer as unknown as
    | {
        height?: number
        on?: (event: "resize", listener: (width: number, height: number) => void) => void
        off?: (event: "resize", listener: (width: number, height: number) => void) => void
      }
    | undefined
  const [rows, setRows] = createSignal(renderer?.height ?? 40)
  const resize = (_width: number, height: number) => setRows(height ?? renderer?.height ?? 40)
  renderer?.on?.("resize", resize)
  onCleanup(() => renderer?.off?.("resize", resize))
  return rows
}

/** The minimal scrollbox surface this view drives. */
interface Scroller {
  scrollBy(delta: number): void
  scrollTo(position: number): void
}

function ThreadView(props: { context: Context; sessionID: string; peerID: string }) {
  const theme = props.context.theme
  // Re-derived from live session data, so the thread grows while it is open.
  const conversations = useConversations(props.context, () => props.sessionID)
  // Messages composed here have no tool call in this session; the peer's copy is
  // their record. Read when the view opens, which is also right after a send.
  const [composed] = createResource(
    () => props.peerID,
    async (id) => {
      const inbox = await props.context.client.session.inbox.list({ sessionID: id }).catch(() => [])
      return composedEntries(props.sessionID, await history(props.context, id), inbox)
    },
  )
  const entries = createMemo(() =>
    [
      ...(conversations().find((t) => t.peerID === props.peerID)?.entries ?? []),
      ...(composed() ?? []),
    ].toSorted((a, b) => a.time - b.time),
  )
  const [peer] = createResource(
    () => props.peerID,
    (id) => props.context.data.session.get(id) ?? lookup(props.context, id),
  )
  let scroller: Scroller | undefined
  const rows = useTerminalRows(props.context)
  const page = () => viewport(rows())

  // A scrollbox inside a dialog never receives keyboard focus, so it scrolls
  // only by wheel unless keys are bound for it — which is what OpenCode's own
  // shell-output dialog does. The modal layer lives as long as this view.
  props.context.ui.dialog.set({ size: "xlarge", centered: true })
  props.context.keymap.layer(() => ({
    mode: "modal",
    commands: [
      {
        bind: "c",
        title: "Compose message",
        group: "Messages",
        run: () => void compose(props.context, props.sessionID, props.peerID),
      },
      { bind: "up", title: "Scroll up", group: "Messages", run: () => scroller?.scrollBy(-1) },
      { bind: "down", title: "Scroll down", group: "Messages", run: () => scroller?.scrollBy(1) },
      {
        bind: "pageup",
        title: "Previous page",
        group: "Messages",
        run: () => scroller?.scrollBy(-page()),
      },
      {
        bind: "pagedown",
        title: "Next page",
        group: "Messages",
        run: () => scroller?.scrollBy(page()),
      },
      { bind: "home", title: "Oldest message", group: "Messages", run: () => scroller?.scrollTo(0) },
      { bind: "end", title: "Newest message", group: "Messages", run: () => scroller?.scrollTo(Infinity) },
    ],
  }))

  const back = () => {
    props.context.ui.dialog.clear()
    void openMessages(props.context)
  }

  return (
    <box paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1} gap={1} flexDirection="column">
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme.text.subdued} onMouseUp={back}>
          ‹ messages
        </text>
        <text
          fg={theme.text.subdued}
          onMouseUp={() => void compose(props.context, props.sessionID, props.peerID)}
        >
          c compose · ↑↓ pgup pgdn scroll · end newest · esc close
        </text>
      </box>

      <box flexDirection="column">
        <text fg={theme.text.default} wrapMode="word">
          <b>{label(props.context, props.peerID, peer())}</b>
        </text>
        <text fg={theme.text.subdued}>{props.peerID}</text>
      </box>

      <Show
        when={entries().length > 0}
        fallback={<text fg={theme.text.subdued}>No messages exchanged with this session yet.</text>}
      >
        {/* Opens on the newest message and keeps following new ones until the reader scrolls away. */}
        <scrollbox
          ref={(element: Scroller) => (scroller = element)}
          height={page()}
          stickyScroll={true}
          stickyStart="bottom"
          scrollX={false}
          verticalScrollbarOptions={{ visible: true }}
          horizontalScrollbarOptions={{ visible: false }}
        >
          <box flexDirection="column" gap={1} paddingRight={1}>
            {/* Index, not For: entries are re-derived on every update, so keying by
                identity would rebuild every row (and lose the reader's place) each time. */}
            <Index each={entries()}>
              {(entry) => (
                <box
                  flexDirection="column"
                  flexShrink={0}
                  paddingLeft={1}
                  border={["left"]}
                  borderColor={
                    entry().direction === "out"
                      ? theme.text.feedback.success.default
                      : theme.text.feedback.warning.default
                  }
                >
                  <text fg={theme.text.subdued}>
                    {entry().direction === "out" ? "sent" : "received"} · {clock(entry().time)}
                  </text>
                  {/* Plain wrapped text: OpenTUI's <markdown> requires a SyntaxStyle the
                      plugin API does not expose, and renders nothing without one. */}
                  <text fg={theme.text.default} wrapMode="word" width="100%">
                    {entry().text}
                  </text>
                </box>
              )}
            </Index>
          </box>
        </scrollbox>
      </Show>
    </box>
  )
}

/** Writes one message to a peer, then returns to the thread — which shows it, if it was sent. */
async function compose(context: Context, sessionID: string, peerID: string) {
  const name = label(context, peerID, await lookup(context, peerID))
  const sent = await composeWith({
    ask: (draft) =>
      context.ui.dialog.prompt({
        title: `Message to ${name}`,
        description: peerID,
        placeholder: "Write a message",
        value: draft,
      }),
    send: async (message) => {
      // The copy of the plugin loaded for this session's directory holds its options and budgets.
      const directory = (await lookup(context, sessionID))?.location?.directory
      await context.client
        .rpc(COMPOSE_RPC)
        .compose({ sessionID, to: peerID, message }, directory ? { location: { directory } } : {})
    },
    failed: (error) =>
      context.ui.toast.show({
        title: "Message not sent",
        message: (error as { message?: string } | undefined)?.message ?? "unknown error",
        variant: "error",
      }),
  })
  if (sent) context.ui.toast.show({ message: `Message queued for ${name}.`, variant: "success" })
  const now = context.ui.router.current()
  if (now.type !== "session" || now.sessionID !== sessionID) return
  context.ui.dialog.show(() => <ThreadView context={context} sessionID={sessionID} peerID={peerID} />)
}

/** Peer picker: sessions this one has talked to first, then everyone reachable. */
async function openMessages(context: Context) {
  const route = context.ui.router.current()
  if (route.type !== "session") {
    context.ui.toast.show({ message: "Open a session to view its messages.", variant: "warning" })
    return
  }

  const sessionID = route.sessionID
  // Loading takes a moment; if the user has moved to another session since,
  // this session's picker would open over it.
  const stillHere = () => {
    const now = context.ui.router.current()
    return now.type === "session" && now.sessionID === sessionID
  }
  const talked = threads(
    merge(await history(context, sessionID), context.data.session.message.list(sessionID) ?? []),
  )
  const fetched = new Map(
    await Promise.all(
      talked
        .filter((thread) => !context.data.session.get(thread.peerID))
        .map(async (thread) => [thread.peerID, await lookup(context, thread.peerID)] as const),
    ),
  )
  const seen = new Set(talked.map((thread) => thread.peerID))
  const self = context.data.session.get(sessionID)

  const others = (context.data.session.list() ?? [])
    .filter((s) => s.id !== sessionID && !s.parentID && !seen.has(s.id))
    .filter((s) => !self || s.location?.directory === self.location?.directory)
    .toSorted((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0))

  const options = [
    ...talked.map((thread) => ({
      title: label(context, thread.peerID, fetched.get(thread.peerID)),
      value: thread.peerID,
      category: "Conversations",
      description: `${thread.entries.length} message${thread.entries.length === 1 ? "" : "s"} · last ${clock(
        thread.entries.at(-1)?.time ?? 0,
      )}`,
    })),
    ...others.map((s) => ({
      title: label(context, s.id),
      value: s.id,
      category: "Other sessions",
      description: context.data.session.status(s.id) === "running" ? "running" : "idle",
    })),
  ]

  if (!stillHere()) return
  if (options.length === 0) {
    context.ui.toast.show({ message: "No other sessions to talk to.", variant: "info" })
    return
  }

  const choice = await context.ui.dialog.select({
    title: "Messages",
    placeholder: "Select a session",
    options,
  })
  if (!choice || !stillHere()) return

  context.ui.dialog.show(() => <ThreadView context={context} sessionID={sessionID} peerID={choice} />)
}

/**
 * One sidebar row's name: the session's title, else its directory — short,
 * on one line, because the sidebar is narrow and the full label wraps. The
 * thread view carries the full directory · agent · model label.
 */
function SidebarName(props: { context: Context; peerID: string }) {
  const [peer] = createResource(
    () => props.peerID,
    (id) => props.context.data.session.get(id) ?? lookup(props.context, id),
  )
  const name = () => {
    const session = peer()
    return session?.title || basename(session?.location?.directory ?? "") || props.peerID
  }
  return (
    <text flexGrow={1} minWidth={0} wrapMode="none" fg={props.context.theme.text.default}>
      {name()}
    </text>
  )
}

function Sidebar(props: { context: Context; sessionID: string }) {
  const theme = props.context.theme
  const [settings] = props.context.storage.store("settings", { initial: { sidebar: true } })
  const conversations = useConversations(props.context, () => props.sessionID)
  const list = createMemo(() => (settings.sidebar ? conversations() : []))
  // Rows are keyed by peer id, a stable string, so a new message updates a
  // row's count instead of rebuilding every row and re-fetching its name.
  const peers = createMemo(() => list().map((thread) => thread.peerID))
  const counts = createMemo(() => new Map(list().map((thread) => [thread.peerID, thread.entries.length])))

  return (
    <Show when={list().length > 0}>
      <box flexDirection="column">
        <text fg={theme.text.default}>
          <b>Messages</b>
          <span style={{ fg: theme.text.subdued }}> ({list().length})</span>
        </text>
        <For each={peers()}>
          {(peerID) => (
            <box
              flexDirection="row"
              gap={1}
              minWidth={0}
              onMouseUp={() => {
                props.context.ui.dialog.show(() => (
                  <ThreadView context={props.context} sessionID={props.sessionID} peerID={peerID} />
                ))
              }}
            >
              <text
                flexShrink={0}
                fg={
                  props.context.data.session.status(peerID) === "running"
                    ? theme.text.feedback.success.default
                    : theme.text.subdued
                }
              >
                •
              </text>
              <SidebarName context={props.context} peerID={peerID} />
              <text flexShrink={0} fg={theme.text.subdued}>
                {counts().get(peerID) ?? 0}
              </text>
            </box>
          )}
        </For>
      </box>
    </Show>
  )
}

function Commands(props: { context: Context }) {
  const [settings, mutate] = props.context.storage.store("settings", { initial: { sidebar: true } })

  props.context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "messaging.open",
        title: "Messages",
        description: "Browse cross-session conversations",
        group: "Messages",
        slash: { name: "messages" },
        palette: true,
        run: () => void openMessages(props.context),
      },
      {
        // Alias. /messages reads as "conversations I have had", /peers as
        // "who could I talk to" — the picker answers both, so both names land.
        id: "messaging.peers",
        title: "Peers",
        description: "Browse cross-session conversations",
        group: "Messages",
        slash: { name: "peers" },
        bind: false,
        run: () => void openMessages(props.context),
      },
      {
        id: "messaging.sidebar",
        title: settings.sidebar ? "Hide messages in sidebar" : "Show messages in sidebar",
        group: "Messages",
        palette: true,
        bind: false,
        run: () =>
          void mutate((draft) => {
            draft.sidebar = !draft.sidebar
          }),
      },
    ],
  }))

  return null
}

export default {
  id: "opencode-sessions.tui",
  setup(context: Context) {
    context.ui.slot({ append: "app", render: () => <Commands context={context} /> })
    context.ui.slot({
      append: "sidebar.content",
      render: (props) => <Sidebar context={context} sessionID={props.sessionID} />,
    })
  },
}
