# WebSocket events

**Hand-written on purpose.** `docs/api/reference.md` is generated from the route table;
WebSocket events are not routes — they are emitted from `packages/org-manager/src/ws-server.ts`,
`packages/org-manager/src/api-server.ts`, `packages/org-manager/src/task-service.ts` and
`packages/cli/src/commands/start.ts`, and consumed by `packages/web-ui/src/api.ts` and the
desktop notification bridge. Nothing generates this list, so **treat it as a guide, not a
contract**: verify against the emit site named in the table before relying on an event.

**Connection**: `ws://localhost:8056` — `?userId=` identifies the connection for targeted
events.

Every event is `{ type, payload, timestamp }`. Types in `COALESCE_EVENT_TYPES`
(`agent:update`, `agent:attention`, `agent:focus`, `agent:mailbox`, `agent:decision`,
`agent:triage`) are coalesced server-side per `${type}:${agentId}` before being flushed
(`ws-server.ts:14-17`, `:138-160`).

## Server → Client

| Event | Emitted from | Description |
|-------|--------------|-------------|
| `connected` | `ws-server.ts:78` | Greeting sent once to each new socket |
| `agent:update` | `ws-server.ts:172` (`broadcastAgentUpdate`), `task-service.ts:2599` / `:2610` / `:2689` | Agent status change |
| `agent:mailbox` | `start.ts:2715` | New item in an agent mailbox |
| `agent:decision` | `start.ts:2719` | Agent attention decision |
| `agent:attention` | `start.ts:2723` | Attention-state change |
| `agent:focus` | `start.ts:2727` | Agent switches focus |
| `agent:triage` | `start.ts:2731` | Triage outcome for a mailbox item |
| `agent:activity_log` | `start.ts:2708` | Agent activity-log entry |
| `agent:paused` / `agent:resumed` / `agent:started` / `agent:stopped` | `start.ts:2742` / `:2746` / `:2750` / `:2754` | Agent lifecycle transitions |
| `task:update` | `ws-server.ts:180` (`broadcastTaskUpdate`) | Task status update |
| `task:create` | `ws-server.ts:188` (`broadcastTaskCreate`) | New task created |
| `task:execution:settled` | `task-service.ts:1894` | Task execution settled (CAS) |
| `task:dispatch:deferred` / `task:dispatch:rearmed` / `task:dispatch:deferred-coalesced` / `task:dispatch:duplicate-rejected` | `task-service.ts:1963` / `:1986` / `:1935` / `:2014` | Dispatch-gate transitions |
| `task:comment` | `task-service.ts:746`, `:6853` | New task comment (includes `replyTo`, `replyToAuthor`, `replyToContent`) |
| `requirement:comment` | `task-service.ts:924` | New requirement comment (same reply fields) |
| `task:log` / `task:log:delta` | `task-service.ts:2497` / `:2447` (also `:6632` / `:6613`, `:6835` / `:6817`) | Task log entry / streaming delta |
| `execution:log` / `execution:log:delta` | `ws-server.ts:267` / `:272`; `task-service.ts:2486` / `:2442` (also `:6631` / `:6612`, `:6834` / `:6816`) | Unified execution log / streaming delta |
| `team:update` | `ws-server.ts:196` (`broadcastTeamUpdate`) | Team changed |
| `deliverable:created` / `deliverable:updated` / `deliverable:removed` | `ws-server.ts:203` (`broadcastDeliverableUpdate`) | Deliverable registry change |
| `chat:message` | `ws-server.ts:211` (`broadcastChat`) | Channel/DM/group message (members only; includes `replyToId`, `replyToSender`, `replyToText`) |
| `chat:proactive_message` | `ws-server.ts:219` | Agent activity log or proactive message (targeted when `targetUserId` is set) |
| `chat:unread_update` | `ws-server.ts:257` | Unread pointer moved for a conversation key |
| `chat:group_created` | `start.ts:1521`, `api-server.ts:1661`, `:6134`, `:6330` | Group chat created |
| `chat:group_updated` | `api-server.ts:6201`, `:6255`, `:6269` | Group chat membership changed |
| `chat:group_deleted` | `api-server.ts:6223` | Group chat deleted |
| `session:stream_state` | `ws-server.ts:250` | One session started/stopped producing output — the authoritative liveness signal |
| `session:title_updated` | `start.ts:1176`, `api-server.ts:4945` | Session renamed |
| `notification` | `api-server.ts:2130` (`sendToUser`) | User notification, targeted by user id |
| `approval:resolved` | `api-server.ts:2142` | Approval reached a terminal state — broadcast, so every client invalidates its pending list |
| `remote:status` | `api-server.ts:2450` (`broadcastRemoteStatus`) | Remote-access status (`RemoteStatusV2` + legacy aliases) |
| `system:announcement` | `start.ts:2775` | System announcement broadcast |
| `system:emergency-stop` | `start.ts:2771` | Emergency stop engaged |
| `ui:browser_ownership` / `ui:terminal_ownership` | `start.ts:1748` / `:1772` | Right-panel ownership handoff |

Pausing and resuming all agents has **no WebSocket event**: it is an HTTP route
(`POST /api/system/pause-all`, `POST /api/system/resume-all`) and the UI refetches system
status. Only per-agent transitions (`agent:paused` / `agent:resumed`) are pushed.

## Client → Server

The socket is broadcast-only in the server→client direction; the client opens a socket to
receive. Actions (send message, rename, pause) go through REST and their effects come
back as the events above.

## Adding an event

An event's name is declared as a loose `string` in **three** places — the server (the
emit site above), the web UI (`api.ts`), and the desktop notification bridge. There is no
union type, so there is no compile-time exhaustiveness check. Adding an event means
updating all three and giving the client a fallback for unknown types; a client that
silently drops an unknown event makes the next debugging session pointless.
