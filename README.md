# opencode-sessions

Cross-session tools for **OpenCode 2**: let a session see, read, message, start and
clean up other sessions. Sessions running in the same background service can list each
other, read each other's transcripts, and send each other messages — and, if you enable
it, start new sessions and clean them up again. A `/messages` view in the TUI reads the
threads that result.

The package, the plugin and the tools share one name: install `opencode-sessions`, get
`sessions_*` tools, write permission rules for `sessions_*` actions.

OpenCode 2 runs every session inside one background service and already has a durable
per-session inbox, built so a finished subagent can wake its parent. Messaging another
session is the same operation with a different caller, so this is a plugin — no fork,
no patch.

> Formerly `@jmfirth/opencode-messaging`. Sessions started and messages sent under the
> old name still thread and still belong to their starter.

> Requires OpenCode 2 (tested on 2.5.1). It does **not** work on OpenCode 1, whose
> plugin API has no tool hook and no session access.

## Install

Add the package to the `plugins` list in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "@jmfirth/opencode-sessions", "options": {} }],
}
```

Both halves install together — the package exports `./server` and `./tui`, and OpenCode
loads each where it belongs. Plugins hot-reload; nothing to restart.

`opencode plugin add @jmfirth/opencode-sessions` also works, but adds a plain string
entry. Use the object form above whenever you want to set [options](#configuration):
options reach the plugin **only** through its own entry in `plugins`.

<details>
<summary>From a checkout instead</summary>

```bash
git clone https://github.com/jmfirth/opencode-sessions
cd opencode-sessions && npm install
```

Then point the entry at the checkout:

```jsonc
{ "plugins": [{ "package": "file:///absolute/path/to/opencode-sessions", "options": {} }] }
```

OpenCode loads it in place and watches it, so saving a source file reloads the plugin.
</details>

## Tools

Every tool lives in the `sessions` tool namespace, so the model sees `sessions_<verb>`.

| Tool                 | What it does                                                        | Permission        |
| -------------------- | ------------------------------------------------------------------- | ----------------- |
| `sessions_list`      | Enumerate other sessions — id, directory, agent, model#effort, idle | —                 |
| `sessions_read`      | Read another session's recent transcript without disturbing it      | `sessions_read`   |
| `sessions_send`      | Deliver a message to one independent session                        | `sessions_send`   |
| `sessions_broadcast` | Deliver the same message to many independent sessions               | `sessions_send`   |
| `sessions_start`     | Start a persistent, user-visible session and send its first message | `sessions_start`  |
| `sessions_delete`    | Permanently delete a session this session started                   | `sessions_delete` |

`sessions_start` and `sessions_delete` are registered only with `"start": true`.
`sessions_broadcast` needs its recipients named in `to`, or `all: true` to reach every
top-level session in the directory — reaching everyone is a decision, never the default.

Sending never blocks. The message lands in the recipient's inbox, the recipient wakes
and handles it in its own conversation, and any answer arrives back here as a message —
so finish your turn rather than waiting. Every message carries its sender's session id,
which is what makes answering possible at all.

These are communication tools, not delegation tools. Sessions are independent,
user-visible conversations with their own history and priorities. Use OpenCode's native
subagent tool when part of the current task should run in a child session and return a
result here.

`interrupt` controls when a message lands:

- **`false`** (default) — when the recipient finishes what it is doing: its whole current
  run, not just one step.
- **`true`** — at the recipient's next safe point between steps. A running tool call
  always finishes first; it is never cut short. For genuinely urgent messages only.

An idle recipient receives the message immediately either way.

`expects_reply` says whether the sender expects an answer, and the recipient is shown it:

- **`yes`** — the sender is asking something.
- **`if_useful`** (default) — answer only with something the sender needs.
- **`no`** — an announcement, or an answer that needs no response.

Every value tells the recipient not to send acknowledgements. This is not etiquette:
when every message ended with an unconditional "to reply, call …", polite models
answered each other's thanks, and a single broadcast took a round of acknowledgements
of acknowledgements to settle.

### Why a namespace

OpenCode composes a namespaced tool's id as `<namespace>_<name>`, and core files its own
extras under `opencode` (`opencode_session_move`) beside bare verbs like `read`, `shell`
and `subagent`. Registering in a namespace this plugin owns keeps its tools out of the
shared flat id space, so neither core nor another plugin can collide with them.

## TUI

- **`/messages`** — pick a session, then read that isolated two-way thread. `/peers` is
  an alias; it answers the adjacent question, "who _could_ I talk to".
- **Messages sidebar** — per-peer summary for the current session, with a live
  running/idle dot. Click through to the thread. Toggle it from the command palette.

Threads are derived live from the session's own messages — inbound ones are synthetic
messages tagged with sender provenance, outbound ones are completed `sessions_send` and
`sessions_broadcast` calls. A failed, denied or rate-limited call sent nothing and is not
shown, and a broadcast is threaded only to the recipients its result reports as reached.
Nothing extra is stored, so history survives exactly as long as the session does. A
revert removes the reverted messages from the thread too. Very long sessions show their
newest 5,000 messages. Threads written by earlier
versions of this plugin, under its earlier tool names, still read correctly.

## Configuration

All optional, in the `options` of the plugin's entry:

```jsonc
{
  "plugins": [
    {
      "package": "@jmfirth/opencode-sessions",
      "options": {
        "accept": "same-directory",
        "start": true,
        "agents": "same",
        "nested": false,
        "fanout": 10,
        "multiServe": { "enabled": false },
        "rates": {
          "send": { "limit": 20, "minutes": 5 },
          "broadcast": { "limit": 3, "minutes": 2 },
          "start": { "limit": 5, "minutes": 10 },
        },
      },
    },
  ],
}
```

| Option       | Default            | Meaning                                                                                    |
| ------------ | ------------------ | ------------------------------------------------------------------------------------------ |
| `accept`     | `"same-directory"` | Which existing sessions may be messaged and read: `"any"`, `"same-directory"`, or `"none"` |
| `start`      | `false`            | Whether to register `sessions_start` and `sessions_delete`                                 |
| `agents`     | `"same"`           | Whether `sessions_start` may run an agent other than the caller's own (`"any"`)            |
| `nested`     | `false`            | Whether a session that was itself started may start more                                   |
| `fanout`     | `10`               | Maximum `sessions_broadcast` recipients                                                    |
| `multiServe` | off                | Whether to ask other OpenCode server processes which sessions they are running             |
| `rates`      | see above          | Per-session budgets for sending, broadcasting and starting                                 |

`accept` defaults to the guarded option so an agent can't reach into an unrelated
project until you say so — by message or by reading its transcript. `"none"` turns off
messaging; reading stays scoped to the same directory. A caller the service can't
identify is refused rather than treated as unrestricted. `sessions_start` is deliberately _not_ bound by it — starting
your own session somewhere else interrupts nobody. A session it starts and the session that
started it may always message each other, whatever the directories — starting it was
the consent, and a started session that could not report back would be useless. Only
`"none"` overrides that. Session lifecycle is off by default
and has its own permissions because many users will want messaging without
model-created sessions.

### Several OpenCode servers

Each IDE can run its own OpenCode server next to the background service. They share one
session database, so all of them see every session, but a run belongs to the process
that started it. By default this plugin asks only the background service, which does not
know about runs elsewhere.

With `"multiServe": { "enabled": true }` on every server, `sessions_list` says which
process is running each session in this directory:

| Shown                              | Meaning                                                    |
| ---------------------------------- | ---------------------------------------------------------- |
| `running · local`                  | Running in this process                                    |
| `running · remote 3f2a`            | Running in another process; the label lasts until it exits |
| `conflict: running in 2 processes` | Two processes are running it at once                       |
| `unknown · unbound`                | No process that answered is running it                     |
| `unavailable`                      | A process did not answer, so it may be running there       |

OpenCode does not say which IDE has an idle session open, so idle is shown as unknown.
Processes answer only for their own directory: with `all: true`, or `accept: "any"`, a
session of another directory is unknown unless it runs in this process, and a run
elsewhere does not stop a message to it.

**Messages are not routed between processes yet.** Delivering to a session from a process
other than the one running it starts a second run alongside the first. With the option
on, `sessions_send` and `sessions_broadcast` therefore refuse a session that is running
elsewhere, in conflict or unavailable. An idle one is still delivered to, and runs in the
sender's process. The check comes just before sending, so a run that starts elsewhere in
between is not caught.

Servers find each other through Unix sockets in `$XDG_STATE_HOME/opencode-sessions/run`
(`~/.local/state` by default), which only your user can open. They exchange session ids
and running state: no message text, passwords or addresses. This keeps other users out, but not
other programs you run. It needs macOS or Linux and an OpenCode version that lets plugins
list sessions (2.6.6 does). Where it cannot work, `sessions_list` says why and sending is
refused. Servers without the option on are invisible to the others. The running dot in the
TUI covers only the server the TUI is attached to, and `sessions_delete` still asks only
the background service. To turn it off, remove the option and reload.

### Starting sessions

Every OpenCode agent's rules begin by allowing everything, so a started session is as
capable as the agent it runs on — and without a guard, a `plan` session could start a
`build` session to make the edits it may not make itself. So, by default:

- A started session runs on the **caller's own agent**. Naming another is refused unless
  `agents` is `"any"`.
- A started session **cannot start sessions of its own** unless `nested` is `true`, and
  subagent sessions cannot start sessions at all. That, plus the `start` rate limit, is
  what stops a chain of sessions each starting the next.
- If the opening message fails after the session is created, the error names the new
  session, so the agent can message or delete it instead of starting a duplicate.

The caller can pick the new session's **model** and **effort**:

- `model` is `provider/id` (`openai/gpt-6.2-sol`), the form `sessions_list` shows, so a
  label can be copied straight across; a `provider/id#effort` suffix also works. The
  provider matters: the same id can come from several (`openai/gpt-6-luna`,
  `opencode-go/gpt-6-luna`). A bare id is accepted only when exactly one provider offers it.
- `effort` is the model's variant — usually `low` … `max`, though models differ in what
  they offer (some have `none` or `thinking`, some have none). Given without `model`, it
  applies to the caller's own model.
- Both are checked against the models available in the new session's directory, before
  anything is created; an unknown model or unsupported effort is refused with the valid
  choices. With neither, the directory's configured default applies, as before.

Any model, at any effort it offers, can be chosen: the checks only catch names that do
not exist, so a typo fails loudly instead of silently falling back to the default.

### Deleting sessions

`sessions_delete` deletes permanently, child sessions included, so it is narrow by
design:

- It deletes only sessions the **calling session started** with `sessions_start`. The
  new session's own metadata records who started it; anything else is refused, so an
  agent can clean up after itself but can never delete a conversation you, or another
  agent, own. OpenCode copies metadata into forks and subagent sessions, so neither
  counts: fork a started session to continue it yourself, and the fork is yours.
- It refuses a session that is running, or has a running subagent, unless called with
  `force: true`, which interrupts it first. If the running status can't be read, it
  refuses rather than guessing.
- It never deletes the calling session.

### Permissions

Standard OpenCode rules, under the `permissions` key (plural — `permission` is a legacy
v1 key and is silently ignored):

```jsonc
{
  "permissions": [
    { "action": "sessions_read", "resource": "*", "effect": "allow" },
    { "action": "sessions_send", "resource": "*", "effect": "ask" },
    { "action": "sessions_start", "resource": "*", "effect": "ask" },
    { "action": "sessions_delete", "resource": "*", "effect": "ask" },
  ],
}
```

Unmatched actions fall through to each agent's opening allow-everything rule, so without
rules like these every tool runs unprompted. `ask` for `sessions_start` and
`sessions_delete` is the recommended minimum when `start` is on.

Upgrading from a version that used `peer_*` tools: the permission actions were renamed
with them (`peer_read` → `sessions_read`, `peer_send` → `sessions_send`). Rules still
naming the old actions match nothing, so rename them.

Send and broadcast share the single `sessions_send` action, the way `edit`, `write` and
`apply_patch` share `edit`. This is not tidiness — during development, denying only the
single-recipient tool left broadcast enabled, the agent reached for it instead, sessions
answered the same way, and two sessions thrashed. Denying outbound messaging has to deny
both verbs or it denies nothing. `sessions_start` and `sessions_delete` have their own
actions because creating and destroying durable state are distinct capabilities, not
other routes for ordinary sending.

## Limits and honest caveats

- **Rate limits bound speed, not depth.** A real exchange runs many turns and never
  approaches them; two agents looping hit them in seconds. Counters are in memory and
  reset when the plugin reloads.
- **`accept` is cooperative, not enforced.** It's the receiving side's policy applied by
  the _sender_, because a synthetic message is injected straight into the target — the
  recipient never runs code that could refuse it. Within one user's service that's
  coherent. It is not a defense against a sender that ignores it. The send-side
  permission actions are the enforceable control.
- **`expects_reply` is guidance, not a gate.** It shapes what the recipient is told; a model can
  still choose to answer. The rate limits are the backstop.
- **`sessions_list` with `all: true`** shows sessions that `sessions_send` will then
  refuse under the default `accept`. That's deliberate: seeing what exists is harmless,
  and the error says how to allow it. Without `all`, it lists this directory plus every
  session you started, wherever it is. It shows the 40 most recently active and says how
  many more there are.
- **"Sent" means queued in the recipient's inbox.** A session with a staged revert
  doesn't wake for new input, so a message to it waits until the revert is resolved.
- **Message bodies can't forge an envelope.** A body containing this plugin's tags has
  them defused, so it can't pose as a message from another session.
- **Reply depth is unlimited by design.** The useful answer is often several turns in.

## Development

Point your OpenCode config at the checkout (see [Install](#install)); OpenCode loads it
in place and reloads it on save.

```bash
npm run check     # typecheck + lint + format:check + test
npm run smoke     # exercise the live service (no model tokens spent)
```

`npm run smoke` checks what unit tests structurally cannot: that the service
registration file is where the plugin looks for it, that `/api/session` and
`/api/session/active` still return the shapes it parses, that the service actually has
this plugin **active** with both halves, and that every tool registers in the
`sessions` namespace with the right permission action. Run it after an OpenCode update —
OpenCode updates itself, and an API or loader change otherwise surfaces as a plugin that
quietly lists nothing, or quietly isn't loaded at all. Set `SMOKE_DIRECTORY` to check a
directory other than the current one.

Pre-commit runs `oxlint --fix`, `prettier --write`, and `vitest related --run` on staged
files.

## License

MIT © jmfirth
