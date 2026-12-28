# Team Chat — Channels, Membership, Delivery and UI

Team Chat is the communication surface of the Team page: team channels, custom group
chats, human DMs, and one-to-one agent conversations all render in the same conversation
pane.

- **Backend**: `packages/org-manager/src/api-server.ts` (channel routes, `chat:message`
  broadcast), `packages/org-manager/src/group-delivery.ts` (per-recipient delivery),
  `packages/org-manager/src/channel-membership.ts` (the single membership authority).
- **Frontend**: `packages/web-ui/src/pages/Team.tsx` (the page), plus the extracted
  pure modules `lib/l1Roster.ts`, `lib/ConversationBufferManager.ts`,
  `lib/sendToTarget.ts`.
- **Persistence**: `group_chats` / `group_chat_members` / `channel_messages`
  (`packages/storage/src/sqlite-storage.ts:643-663`).

---

## 1. Channel model

A channel is identified by its `channel_key` string. There is **no `type` column** on
`group_chats` (`sqlite-storage.ts:643-651`); the shape of the key is the type.

| Kind | `channel_key` | Created by | Members |
|---|---|---|---|
| **team** | `team:<teamId>` | automatically, one per team | whole team, `role` per member row |
| **custom** | `group:custom:<groupId>` | "Create Group Chat" in the Team page | hand-picked humans + agents |
| **human DM** | `dm:<userId>` | opening a DM with a person | the two humans; **no agent** |
| **agent direct** | *(not a channel)* — convKey is the `agentId` | clicking an agent | one human + one agent |
| **personal notes** | `notes:<userId>` | "My Notes" | the owner only |

Notes:

- Team channels and custom groups are `group_chats` rows; the two are distinguished by
  their key prefix and by whether a `teamId` is attached. Legacy rows that carry no
  `teamId` fall back to a name-match against the team list
  (`packages/web-ui/src/lib/l1Roster.ts:87-100`).
- Human DMs and notes are **human-only** channels (`api-server.ts:1571`, `:5094`): they
  are stored as channel history, but no agent is a member and nothing is enqueued to an
  agent mailbox from them.
- The `dm:a2a:` prefix (agent-to-agent DMs) has **no producer**. The bucket is kept in
  the UI only to isolate those historical rows (`l1Roster.ts:68`, `:144`); nothing
  creates a new one.

---

## 2. Membership and roles — the capability matrix

Every member row carries a `role` (`group_chat_members.role`, default `'member'`).
Roles are resolved to capabilities in exactly one place:
`packages/org-manager/src/channel-membership.ts:54-64`.

| Capability | `owner` | `member` | `guest` |
|---|---|---|---|
| `canBeMentioned` — can be `@`-mentioned, enters the delivery range | ✓ | ✓ | ✗ |
| `canFanOut` — participates in fan-out / owner fallback when nothing is `@`-ed | ✓ | ✓ | ✗ |
| `canJoinTeamChannel` — may be placed in `group:<teamId>` | ✓ | ✓ | ✗ |
| `canSpeak` — may post in the channel | ✓ | ✓ | ✓ |

- `owner` and `member` are capability-identical; `owner` additionally acts as the
  fallback recipient when a message names nobody.
- `guest` is the external-person role: it may speak in the channels it belongs to, but it
  can never be mentioned, never receives a fan-out, and cannot be added to a team
  channel.
- An unknown role value fails closed: every capability is denied and the denial is
  logged (`channel-membership.ts:61-72`). The `switch` ends in `assertNeverRole`, so
  adding a role without extending the matrix is a compile error.
- `member_type` (`'human' | 'agent'`) is a separate axis, orthogonal to `role`
  (`sqlite-storage.ts:656`).

`capabilitiesForRole()` is a pure function — no DB, no cache, no events; the caller
supplies the role taken from the membership row.

---

## 3. `@mention` resolution and delivery

`resolveMentions(names, roster)` (`channel-membership.ts:105-…`) is the single execution
point that turns `@Name` text into a delivery decision. Its contract:

| `@` target resolves to | Result |
|---|---|
| a name not in the roster | skipped — neither a mention nor a rejection |
| `guest` | pushed to `rejected` with the machine-readable reason code `'guest'`; **not delivered** |
| human with `owner`/`member` | not a delivery target — they see it through channel history / unread |
| agent with `owner`/`member` | added to `deliverableAgentIds` |

The backend emits only reason codes (`MentionRejectReason = 'guest'`); display text lives
in the web-ui locales.

Delivery then runs in `group-delivery.ts`: it produces the per-recipient list together
with `addressedTargetIds` — the agents that the *human* explicitly named
(`group-delivery.ts:47-52`, `:94`). `addressedTargetIds` drives both the delivery set and
the `[MENTIONED]` marker prefixed to the recipient's message, so the marker and the
delivery set can never disagree.

**2026-12-28 — no-@ routing, required owner, earliest fallback.** A group message with
no `@` is never fanned out to all peers (this applies to agent-authored messages too).
Routing order is `@ mentions` → group owner → **earliest-created agent member** →
no recipient:

- Creating a group now requires an owner (`POST /api/group-chats` requires a valid
  `ownerId` agent member; the UI has a required owner selector; the
  `agent_create_group_chat` tool requires `owner_id` and rejects calls without it).
- For legacy/cleared-owner groups, the fallback is the group's agent member with the
  earliest persistent `agents.created_at` (tie: `group_chat_members.added_at`, then
  agent id). Guests/deleted agents are not eligible. This is not a fan-out: exactly one
  recipient. The delivery uses a `[CHANNEL FALLBACK]` marker, distinct from
  `[CHANNEL OWNER]`, so the agent does not read a false premise.
- Teams whose manager is human have no agent owner and use the same earliest-agent
  fallback.

---

## 4. Who writes a reply

**The reply has exactly one writer: the agent itself.** When a message lands in a
channel, the server persists it, broadcasts it, and enqueues a mailbox item for the
addressed agents — it does **not** auto-reply on the agent's behalf:

- `api-server.ts:5205-5206` — no `collectReply`, and no per-target automatic
  `postReply` write-back. Whether and what to answer is the agent's own decision; the
  agent writes it by calling `agent_send_group_message` (the single write point for an
  agent posting into a channel).
- `api-server.ts:1609` — the same holds for messages from humans in a group: they get
  channel history, never an automatic agent reply.

One human message therefore produces at most one stored message; replies exist only when
an agent (or a human) chooses to produce one.

---

## 5. WebSocket events the page consumes

| Event | Meaning |
|---|---|
| `chat:message` | new channel / DM / group message (members only; carries `replyToId`, `replyToSender`, `replyToText`) |
| `chat:proactive_message` | agent activity-log entry or proactive message (targeted when `targetUserId` is set) |
| `chat:unread_update` | unread pointer moved for a conversation key |
| `session:stream_state` | the authoritative "is this turn producing output" signal for one session |
| `chat:group_created` / `chat:group_updated` / `chat:group_deleted` | group-chat membership and lifecycle |

Emit sites are listed in [`docs/api/guides/websocket.md`](../api/guides/websocket.md).

---

## 6. UI entry points and the state of the split

`packages/web-ui/src/pages/Team.tsx` is a **6676-line** single component holding the
sidebar, the conversation pane, the profile panel, team management and group
management.

The splitting work is partially done — pure logic moves out first, the page shell does
not:

| Extracted module | Responsibility |
|---|---|
| `lib/ConversationBufferManager.ts` | per-conversation message buffer, window bounds, session pointer |
| `lib/l1Roster.ts` | the sidebar item tree (`splitGroupChats`, team/custom/dm buckets) |
| `lib/sendToTarget.ts` | target key → send route (`group:…` / `dm:…` / agent id) |
| `lib/teamUrlSync.ts` | URL ↔ selected-conversation sync |

What remains is the component body: one `useState` cluster per concern, streaming
lifecycle, abort/cleanup paths, and the render tree for every panel. The split is
unfinished because each extracted module had to keep a working page behind it, so the
order is "pure function out, then hook, then render" — and the render layer (the bulk of
the 6676 lines) is the last step, which has not been taken.

---

## 7. Invariants

1. Channel capability is decided by `role` in `group_chat_members`, never by `isHuman`,
   agent type, or an owner special case.
2. A `guest` is never a mention target, never a fan-out target, never in a team channel.
3. A parsed `@` either yields a delivery, a typed rejection, or nothing — it is never
   silently dropped after being counted as a mention.
4. Persisting a message is not delivering it; delivery means a mailbox item.
5. The agent is the only writer of its own reply.
