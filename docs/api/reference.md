# Markus HTTP API reference

> **Generated — do not edit.** Produced from `APIServer.buildRouteTable()` and
> `ROLE_RULES` by `scripts/gen-api-reference.mjs`. To change a line here, change
> the route declaration (or the comment above it) and run `pnpm api:docs`.
>
> Flow, trade-offs and "which of these do I want" live in `docs/api/guides/`,
> which is hand-written on purpose — the code cannot answer those questions.

Routes: **420** · with a description: **34** · groups: **41**

Base URL: `http://localhost:8056`. Authentication: JWT cookie `markus_token`, or `Authorization: Bearer <token>`.
`min role` is the lowest org role that may call the route (`member` < `admin` < `owner`).

## Contents

- [Auth](#auth) — 8
- [Avatars](#avatars) — 2
- [Uploads](#uploads) — 3
- [Agents](#agents) — 46
- [Sessions / Channels](#sessions-channels) — 5
- [Group Chats](#group-chats) — 7
- [Teams](#teams) — 15
- [Roles](#roles) — 2
- [Tasks](#tasks) — 38
- [Execution](#execution) — 1
- [Deliverables / Knowledge](#deliverables-knowledge) — 11
- [Reviews](#reviews) — 3
- [Requirements](#requirements) — 14
- [Projects](#projects) — 6
- [Milestones (里程碑)](#milestones-) — 5
- [Notifications](#notifications) — 4
- [Message search](#message-search) — 1
- [Activity feed](#activity-feed) — 1
- [Users](#users) — 6
- [API Keys](#api-keys) — 3
- [Orgs](#orgs) — 3
- [Message](#message) — 1
- [Skills](#skills) — 9
- [Model Catalog](#model-catalog) — 5
- [Settings](#settings) — 63
- [Integrations](#integrations) — 21
- [Approvals](#approvals) — 3
- [Usage](#usage) — 2
- [Audit](#audit) — 4
- [Plan](#plan) — 2
- [Reports](#reports) — 7
- [Gateway](#gateway) — 19
- [Builder](#builder) — 28
- [Hub](#hub) — 5
- [Templates](#templates) — 4
- [Team Templates](#team-templates) — 4
- [Governance / Workflows](#governance-workflows) — 12
- [System](#system) — 21
- [Files](#files) — 7
- [External Agents](#external-agents) — 3
- [Handled in route(), previously missing from this table](#handled-in-route-previously-missing-from-this-table) — 16

## Auth

| Method | Path | Min role | Description |
|---|---|---|---|
| POST | `/api/auth/login` | member | Login, returns JWT Cookie |
| POST | `/api/auth/hub-login` | member |  |
| POST | `/api/auth/logout` | member |  |
| GET | `/api/auth/me` | member |  |
| POST | `/api/auth/change-password` | member |  |
| POST | `/api/auth/setup` | member |  |
| GET | `/api/auth/invite-info` | member |  |
| PUT | `/api/auth/profile` | member |  |

## Avatars

| Method | Path | Min role | Description |
|---|---|---|---|
| POST | `/api/avatars/upload` | member |  |
| GET | `/api/avatars/:id*` | member |  |

## Uploads

| Method | Path | Min role | Description |
|---|---|---|---|
| POST | `/api/uploads` | member |  |
| GET | `/api/uploads/:id*` | member |  |
| GET | `/api/attachments/:id*` | member | 附件字节（内容寻址）。前端 <img src> 直接命中，需要登录态之外的可访问性。 |

## Agents

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/agents` | member | List all agents _(declaration covers GET, POST)_ |
| POST | `/api/agents` | admin | see GET /api/agents |
| GET | `/api/agents/role-updates` | member |  |
| GET | `/api/agents/:id/sessions` | member |  |
| POST | `/api/agents/:id/sessions` | admin | see GET /api/agents/:id/sessions |
| GET | `/api/agents/:id/sessions/:id/stream` | member |  |
| GET | `/api/agents/:id/sessions/:id/stream/status` | member |  |
| PUT | `/api/sessions/:id/model-override` | member |  |
| PATCH | `/api/sessions/:id/title` | member |  |
| POST | `/api/agents/:id/start` | admin |  |
| POST | `/api/agents/:id/stop` | admin | see POST /api/agents/:id/start |
| POST | `/api/agents/:id/cancel-processing` | admin | see POST /api/agents/:id/start |
| POST | `/api/agents/:id/daily-report` | admin | see POST /api/agents/:id/start |
| POST | `/api/agents/:id/message` | admin | see POST /api/agents/:id/start |
| POST | `/api/agents/:id/evolve-from-message` | admin | see POST /api/agents/:id/start |
| GET | `/api/agents/:id` | member |  |
| DELETE | `/api/agents/:id` | admin | see GET /api/agents/:id |
| GET | `/api/agents/:id/mind` | member |  |
| GET | `/api/agents/:id/mailbox` | member |  |
| POST | `/api/agents/:id/mailbox/:id/drop` | admin |  |
| POST | `/api/agents/:id/mailbox/recover-stale` | admin |  |
| GET | `/api/agents/:id/decisions` | member |  |
| GET | `/api/agents/:id/metrics` | member |  |
| PATCH | `/api/agents/:id/config` | admin |  |
| GET | `/api/agents/:id/memory` | member |  |
| GET | `/api/agents/:id/memory/sessions/:id` | member |  |
| PUT | `/api/agents/:id/memory/daily` | admin |  |
| PUT | `/api/agents/:id/memory/longterm` | admin |  |
| PUT | `/api/agents/:id/memory/notebook` | admin |  |
| GET | `/api/agents/:id/files` | member |  |
| PUT | `/api/agents/:id/files/:id` | admin |  |
| PUT | `/api/agents/:id/system-prompt` | admin |  |
| GET | `/api/agents/:id/role-status` | member |  |
| GET | `/api/agents/:id/role-diff` | member |  |
| POST | `/api/agents/:id/role-sync` | admin |  |
| POST | `/api/agents/:id/role-smart-sync` | admin |  |
| POST | `/api/agents/:id/skills` | admin |  |
| DELETE | `/api/agents/:id/skills/:id` | admin |  |
| POST | `/api/agents/:id/tools/:id/toggle` | admin |  |
| GET | `/api/agents/:id/activities` | member |  |
| GET | `/api/agents/:id/recent-activities` | member |  |
| GET | `/api/agents/:id/activity-logs` | member |  |
| GET | `/api/agents/:id/heartbeat` | member |  |
| POST | `/api/agents/:id/heartbeat/trigger` | admin |  |
| DELETE | `/api/agents/:id/wakeups/:id` | admin |  |
| POST | `/api/agents/:id/command` | admin |  |

## Sessions / Channels

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/sessions/:id/messages` | member | Get session message history |
| GET | `/api/sessions/:id/messages/:id` | member |  |
| DELETE | `/api/sessions/:id` | member |  |
| GET | `/api/channels/:id/messages` | member |  |
| POST | `/api/channels/:id/messages` | member | see GET /api/channels/:id/messages |

## Group Chats

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/group-chats` | member | List group chats for current user _(declaration covers GET, POST)_ |
| POST | `/api/group-chats` | member | see GET /api/group-chats |
| GET | `/api/group-chats/:id` | member |  |
| PATCH | `/api/group-chats/:id` | member | see GET /api/group-chats/:id |
| DELETE | `/api/group-chats/:id` | member | see GET /api/group-chats/:id |
| POST | `/api/group-chats/:id/members` | member |  |
| DELETE | `/api/group-chats/:id/members/:id` | member |  |

## Teams

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/teams` | member | List teams _(declaration covers GET, POST)_ |
| POST | `/api/teams` | admin | see GET /api/teams |
| PATCH | `/api/teams/:id` | admin |  |
| DELETE | `/api/teams/:id` | admin | see PATCH /api/teams/:id |
| POST | `/api/teams/:id/members` | admin |  |
| DELETE | `/api/teams/:id/members/:id` | admin |  |
| POST | `/api/teams/:id/start` | admin |  |
| POST | `/api/teams/:id/stop` | admin | see POST /api/teams/:id/start |
| POST | `/api/teams/:id/pause` | admin | see POST /api/teams/:id/start |
| POST | `/api/teams/:id/resume` | admin | see POST /api/teams/:id/start |
| GET | `/api/teams/:id/status` | member |  |
| GET | `/api/teams/:id/files` | member |  |
| GET | `/api/teams/:id/files/:id` | member |  |
| PUT | `/api/teams/:id/files/:id` | admin | see GET /api/teams/:id/files/:id |
| GET | `/api/teams/:id/export` | member |  |

## Roles

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/roles` | member | List available role templates |
| GET | `/api/roles/:id*` | member |  |

## Tasks

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/tasks` | member | List tasks (supports `?status=`, `?assignedAgentId=` filters) _(declaration covers GET, POST)_ |
| POST | `/api/tasks` | member | see GET /api/tasks |
| GET | `/api/tasks/scheduled` | member |  |
| GET | `/api/tasks/deliverables` | member |  |
| GET | `/api/tasks/dashboard` | member |  |
| GET | `/api/taskboard` | member |  |
| GET | `/api/taskboard/summary` | member |  |
| GET | `/api/ops/dashboard` | member |  |
| GET | `/api/tasks/:id` | member |  |
| PUT | `/api/tasks/:id` | member |  |
| DELETE | `/api/tasks/:id` | member | see PUT /api/tasks/:id |
| POST | `/api/tasks/:id/approve` | member |  |
| POST | `/api/tasks/:id/reject` | member |  |
| POST | `/api/tasks/:id/cancel` | member |  |
| GET | `/api/tasks/:id/context` | member |  |
| GET | `/api/tasks/:id/dependents` | member |  |
| POST | `/api/tasks/:id/run` | member |  |
| GET | `/api/tasks/:id/subtasks` | member |  |
| POST | `/api/tasks/:id/subtasks` | member | see GET /api/tasks/:id/subtasks |
| DELETE | `/api/tasks/:id/subtasks/:id` | member |  |
| POST | `/api/tasks/:id/subtasks/:id/complete` | member |  |
| POST | `/api/tasks/:id/subtasks/:id/cancel` | member | see POST /api/tasks/:id/subtasks/:id/complete |
| GET | `/api/tasks/:id/comments` | member |  |
| POST | `/api/tasks/:id/comments` | member | see GET /api/tasks/:id/comments |
| GET | `/api/tasks/:id/history` | member |  |
| POST | `/api/tasks/:id/pause` | member |  |
| POST | `/api/tasks/:id/resume` | member |  |
| POST | `/api/tasks/:id/retry` | member |  |
| POST | `/api/tasks/:id/revision` | member |  |
| POST | `/api/tasks/:id/accept` | member |  |
| POST | `/api/tasks/:id/archive` | member |  |
| POST | `/api/tasks/:id/request-approval` | member |  |
| PUT | `/api/tasks/:id/schedule` | member |  |
| POST | `/api/tasks/:id/schedule/pause` | member |  |
| POST | `/api/tasks/:id/schedule/resume` | member |  |
| POST | `/api/tasks/:id/schedule/run-now` | member |  |
| GET | `/api/tasks/:id/logs` | member |  |
| GET | `/api/tasks/:id/logs/summary` | member |  |

## Execution

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/execution-logs` | member |  |

## Deliverables / Knowledge

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/deliverables` | member |  |
| POST | `/api/deliverables` | member | see GET /api/deliverables |
| GET | `/api/deliverables/health` | member |  |
| GET | `/api/deliverables/:id` | member |  |
| PUT | `/api/deliverables/:id` | member | see GET /api/deliverables/:id |
| DELETE | `/api/deliverables/:id` | member | see GET /api/deliverables/:id |
| POST | `/api/knowledge` | member |  |
| GET | `/api/knowledge/search` | member |  |
| DELETE | `/api/knowledge/:id` | member |  |
| POST | `/api/knowledge/:id/flag-outdated` | member |  |
| POST | `/api/knowledge/:id/verify` | member |  |

## Reviews

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/reviews` | member |  |
| POST | `/api/reviews` | member | see GET /api/reviews |
| GET | `/api/reviews/:id` | member |  |

## Requirements

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/requirements` | member |  |
| POST | `/api/requirements` | member | see GET /api/requirements |
| GET | `/api/requirements/:id` | member |  |
| PUT | `/api/requirements/:id` | member | see GET /api/requirements/:id |
| DELETE | `/api/requirements/:id` | member | see GET /api/requirements/:id |
| POST | `/api/requirements/:id/status` | member |  |
| POST | `/api/requirements/:id/approve` | member |  |
| POST | `/api/requirements/:id/tasks/approve-bulk` | member |  |
| POST | `/api/requirements/:id/reject` | member |  |
| POST | `/api/requirements/:id/cancel` | member |  |
| POST | `/api/requirements/:id/request-approval` | member |  |
| GET | `/api/requirements/:id/comments` | member |  |
| POST | `/api/requirements/:id/comments` | member | see GET /api/requirements/:id/comments |
| GET | `/api/requirements/:id/history` | member |  |

## Projects

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/projects` | member | List projects _(declaration covers GET, POST)_ |
| POST | `/api/projects` | member | see GET /api/projects |
| POST | `/api/projects/:id/knowledge/sync` | member |  |
| GET | `/api/projects/:id` | member |  |
| PUT | `/api/projects/:id` | member | see GET /api/projects/:id |
| DELETE | `/api/projects/:id` | member | see GET /api/projects/:id |

## Milestones (里程碑)

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/milestones` | member | List a project's milestones, each carrying progress derived from its requirements _(declaration covers GET, POST)_ |
| POST | `/api/milestones` | member | see GET /api/milestones |
| GET | `/api/milestones/:id` | member | Get / update / delete one milestone; delete unlinks its requirements (never deletes them) _(declaration covers GET, PUT, DELETE)_ |
| PUT | `/api/milestones/:id` | member | see GET /api/milestones/:id |
| DELETE | `/api/milestones/:id` | member | see GET /api/milestones/:id |

## Notifications

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/notifications` | member |  |
| POST | `/api/notifications` | member | see GET /api/notifications |
| POST | `/api/notifications/mark-all-read` | member |  |
| POST | `/api/notifications/:id*` | member |  |

## Message search

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/messages/search` | member |  |

## Activity feed

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/activity` | member |  |

## Users

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/users` | member | List human users (includes `hasJoined` flag) _(declaration covers GET, POST)_ |
| POST | `/api/users` | admin | see GET /api/users |
| PATCH | `/api/users/:id` | admin |  |
| POST | `/api/users/:id/reset-password` | admin |  |
| POST | `/api/users/:id/reinvite` | admin |  |
| DELETE | `/api/users/:id*` | admin |  |

## API Keys

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/keys` | member |  |
| POST | `/api/keys` | member | see GET /api/keys |
| DELETE | `/api/keys/:id*` | member |  |

## Orgs

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/orgs` | member |  |
| POST | `/api/orgs` | member | see GET /api/orgs |
| POST | `/api/orgs/:id/cross-org-policy` | member |  |

## Message

| Method | Path | Min role | Description |
|---|---|---|---|
| POST | `/api/message` | member |  |

## Skills

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/skills` | member |  |
| GET | `/api/skills/builtin` | member |  |
| POST | `/api/skills/install` | member |  |
| GET | `/api/skills/registry` | member |  |
| GET | `/api/skills/registry/skillhub` | member |  |
| GET | `/api/skills/registry/skillssh` | member |  |
| GET | `/api/skills/:id` | member |  |
| GET | `/api/skills/:id/files` | member |  |
| DELETE | `/api/skills/installed/:id*` | member |  |

## Model Catalog

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/models/catalog` | member |  |
| GET | `/api/models/catalog/:id` | member |  |
| POST | `/api/models/catalog/refresh` | owner |  |
| POST | `/api/models/validate-key` | member |  |
| GET | `/api/models/live/:id` | member |  |

## Settings

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/license` | owner |  |
| POST | `/api/license/refresh` | owner |  |
| POST | `/api/license/activate` | owner |  |
| POST | `/api/license/trial` | owner |  |
| POST | `/api/license/import` | owner |  |
| POST | `/api/license/deactivate` | owner |  |
| GET | `/api/settings/telemetry` | member |  |
| POST | `/api/settings/telemetry` | admin | see GET /api/settings/telemetry |
| GET | `/api/cu/status` | member |  |
| GET | `/api/settings/hub` | member |  |
| GET | `/api/settings/org` | member |  |
| PUT | `/api/settings/org` | admin | see GET /api/settings/org |
| POST | `/api/settings/org` | admin | see GET /api/settings/org |
| GET | `/api/settings/hub-token` | member |  |
| POST | `/api/settings/hub-token` | member | see GET /api/settings/hub-token |
| POST | `/api/settings/subscription-key` | owner |  |
| GET | `/api/settings/llm` | member |  |
| POST | `/api/settings/llm` | admin | see GET /api/settings/llm |
| GET | `/api/settings/llm/models` | member |  |
| POST | `/api/settings/llm/restore-recommended` | admin |  |
| POST | `/api/settings/llm/sync-openrouter` | admin |  |
| GET | `/api/settings/llm/routing` | member |  |
| GET | `/api/settings/agent` | member |  |
| POST | `/api/settings/agent` | admin | see GET /api/settings/agent |
| GET | `/api/settings/network` | member |  |
| POST | `/api/settings/network` | owner | see GET /api/settings/network |
| GET | `/api/settings/browser` | member |  |
| POST | `/api/settings/browser` | admin | see GET /api/settings/browser |
| GET | `/api/settings/browser/check` | member |  |
| POST | `/api/settings/browser/test-auto-click` | admin |  |
| POST | `/api/settings/browser/test-concurrent` | admin |  |
| DELETE | `/api/settings/browser/test-concurrent` | admin | see POST /api/settings/browser/test-concurrent |
| GET | `/api/settings/computer-use` | member |  |
| POST | `/api/settings/computer-use/check` | admin |  |
| POST | `/api/settings/computer-use/request-permission` | admin |  |
| POST | `/api/settings/computer-use/open-settings` | admin |  |
| POST | `/api/settings/computer-use/reveal-helper` | admin |  |
| GET | `/api/settings/search` | member |  |
| POST | `/api/settings/search` | admin | see GET /api/settings/search |
| POST | `/api/settings/search/test` | admin |  |
| GET | `/api/settings/env-models` | member |  |
| POST | `/api/settings/env-models` | owner | see GET /api/settings/env-models |
| GET | `/api/settings/detect-ollama` | member |  |
| POST | `/api/settings/export` | owner |  |
| POST | `/api/settings/import` | owner |  |
| POST | `/api/settings/import/openclaw` | owner |  |
| PATCH | `/api/settings/llm/providers/:id` | owner |  |
| PUT | `/api/settings/llm/providers/:id` | owner | see PATCH /api/settings/llm/providers/:id |
| DELETE | `/api/settings/llm/providers/:id` | owner | see PATCH /api/settings/llm/providers/:id |
| POST | `/api/settings/llm/providers` | owner |  |
| POST | `/api/settings/llm/providers/:id/models` | owner |  |
| DELETE | `/api/settings/llm/providers/:id/models/:id` | owner |  |
| POST | `/api/settings/llm/providers/:id/models/refresh` | owner |  |
| POST | `/api/settings/llm/providers/:id/model` | owner |  |
| POST | `/api/settings/llm/providers/:id/toggle` | owner |  |
| POST | `/api/settings/llm/providers/:id/test` | owner |  |
| GET | `/api/settings/oauth/providers` | member |  |
| GET | `/api/settings/oauth/profiles` | member |  |
| POST | `/api/settings/oauth/login` | admin |  |
| POST | `/api/settings/oauth/callback` | admin |  |
| GET | `/api/settings/oauth/status` | member |  |
| DELETE | `/api/settings/oauth/profiles/:id` | admin |  |
| POST | `/api/settings/oauth/setup-token` | admin |  |

## Integrations

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/settings/integrations` | member |  |
| GET | `/api/settings/integrations/:id` | member |  |
| POST | `/api/settings/integrations/:id` | admin | see GET /api/settings/integrations/:id |
| DELETE | `/api/settings/integrations/:id` | admin | see GET /api/settings/integrations/:id |
| POST | `/api/settings/integrations/:id/test` | admin |  |
| GET | `/api/settings/integrations/instances` | member | Bot instances. The generic single-segment regex above only describes the `:platform` routes, so these longer paths need their own entries — otherwise a wrong method falls through to 404 instead of 405. _(declaration covers GET, POST)_ |
| POST | `/api/settings/integrations/instances` | admin | see GET /api/settings/integrations/instances |
| GET | `/api/settings/integrations/instances/:id` | member |  |
| POST | `/api/settings/integrations/instances/:id` | admin | see GET /api/settings/integrations/instances/:id |
| DELETE | `/api/settings/integrations/instances/:id` | admin | see GET /api/settings/integrations/instances/:id |
| POST | `/api/settings/integrations/instances/:id/test` | admin |  |
| GET | `/api/settings/integrations/instances/:id/connection-test` | member |  |
| POST | `/api/settings/integrations/instances/:id/connection-test` | admin | see GET /api/settings/integrations/instances/:id/connection-test |
| GET | `/api/settings/integrations/instances/:id/channels` | member |  |
| PUT | `/api/settings/integrations/instances/:id/channels` | admin | see GET /api/settings/integrations/instances/:id/channels |
| GET | `/api/settings/integrations/feishu/notifications` | member |  |
| PUT | `/api/settings/integrations/feishu/notifications` | admin | see GET /api/settings/integrations/feishu/notifications |
| GET | `/api/settings/integrations/feishu/chats` | member |  |
| POST | `/api/settings/integrations/feishu/test-message` | admin |  |
| POST | `/api/settings/integrations/feishu/register` | admin |  |
| GET | `/api/settings/integrations/feishu/register/status` | member |  |

## Approvals

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/approvals` | member |  |
| POST | `/api/approvals` | member | see GET /api/approvals |
| POST | `/api/approvals/:id*` | member |  |

## Usage

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/usage` | member |  |
| GET | `/api/usage/agents` | member |  |

## Audit

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/audit` | member |  |
| GET | `/api/audit/summary` | member |  |
| GET | `/api/audit/tokens` | member |  |
| GET | `/api/facts` | member | Read facts — active rows plus their verification state |

## Plan

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/plan` | member |  |
| POST | `/api/plan` | member | see GET /api/plan |

## Reports

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/reports` | member | List reports |
| POST | `/api/reports/generate` | member |  |
| GET | `/api/reports/:id` | member |  |
| POST | `/api/reports/:id/plan/approve` | member |  |
| POST | `/api/reports/:id/plan/reject` | member |  |
| GET | `/api/reports/:id/feedback` | member |  |
| POST | `/api/reports/:id/feedback` | member | see GET /api/reports/:id/feedback |

## Gateway

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/gateway/info` | member |  |
| POST | `/api/gateway/register` | member |  |
| POST | `/api/gateway/auth` | member |  |
| POST | `/api/gateway/message` | member |  |
| GET | `/api/gateway/status` | member |  |
| GET | `/api/gateway/manual` | member |  |
| GET | `/api/gateway/team` | member |  |
| GET | `/api/gateway/projects` | member |  |
| GET | `/api/gateway/requirements` | member |  |
| GET | `/api/gateway/deliverables` | member |  |
| POST | `/api/gateway/deliverables` | member | see GET /api/gateway/deliverables |
| POST | `/api/gateway/sync` | member |  |
| PUT | `/api/gateway/deliverables/:id` | member |  |
| POST | `/api/gateway/tasks/:id/accept` | member |  |
| POST | `/api/gateway/tasks/:id/progress` | member | see POST /api/gateway/tasks/:id/accept |
| POST | `/api/gateway/tasks/:id/complete` | member | see POST /api/gateway/tasks/:id/accept |
| POST | `/api/gateway/tasks/:id/fail` | member | see POST /api/gateway/tasks/:id/accept |
| POST | `/api/gateway/tasks/:id/delegate` | member | see POST /api/gateway/tasks/:id/accept |
| POST | `/api/gateway/tasks/:id/subtasks` | member | see POST /api/gateway/tasks/:id/accept |

## Builder

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/builder/artifacts` | admin |  |
| GET | `/api/builder/artifacts/installed` | admin |  |
| POST | `/api/builder/artifacts/save` | admin |  |
| POST | `/api/builder/artifacts/import` | admin |  |
| GET | `/api/builder/artifacts/agents/:id` | admin |  |
| DELETE | `/api/builder/artifacts/agents/:id` | admin | see GET /api/builder/artifacts/agents/:id |
| GET | `/api/builder/artifacts/teams/:id` | admin | see GET /api/builder/artifacts/agents/:id |
| DELETE | `/api/builder/artifacts/teams/:id` | admin | see GET /api/builder/artifacts/agents/:id |
| GET | `/api/builder/artifacts/skills/:id` | admin | see GET /api/builder/artifacts/agents/:id |
| DELETE | `/api/builder/artifacts/skills/:id` | admin | see GET /api/builder/artifacts/agents/:id |
| POST | `/api/builder/artifacts/agents/:id/ensure-slug` | admin |  |
| POST | `/api/builder/artifacts/teams/:id/ensure-slug` | admin | see POST /api/builder/artifacts/agents/:id/ensure-slug |
| POST | `/api/builder/artifacts/skills/:id/ensure-slug` | admin | see POST /api/builder/artifacts/agents/:id/ensure-slug |
| POST | `/api/builder/artifacts/agents/:id/install` | admin |  |
| POST | `/api/builder/artifacts/teams/:id/install` | admin | see POST /api/builder/artifacts/agents/:id/install |
| POST | `/api/builder/artifacts/skills/:id/install` | admin | see POST /api/builder/artifacts/agents/:id/install |
| POST | `/api/builder/artifacts/agents/:id/uninstall` | admin |  |
| POST | `/api/builder/artifacts/teams/:id/uninstall` | admin | see POST /api/builder/artifacts/agents/:id/uninstall |
| POST | `/api/builder/artifacts/skills/:id/uninstall` | admin | see POST /api/builder/artifacts/agents/:id/uninstall |
| POST | `/api/builder/artifacts/agents/:id/images` | admin |  |
| POST | `/api/builder/artifacts/teams/:id/images` | admin | see POST /api/builder/artifacts/agents/:id/images |
| POST | `/api/builder/artifacts/skills/:id/images` | admin | see POST /api/builder/artifacts/agents/:id/images |
| GET | `/api/builder/artifacts/agents/:id/images/:id` | admin |  |
| DELETE | `/api/builder/artifacts/agents/:id/images/:id` | admin | see GET /api/builder/artifacts/agents/:id/images/:id |
| GET | `/api/builder/artifacts/teams/:id/images/:id` | admin | see GET /api/builder/artifacts/agents/:id/images/:id |
| DELETE | `/api/builder/artifacts/teams/:id/images/:id` | admin | see GET /api/builder/artifacts/agents/:id/images/:id |
| GET | `/api/builder/artifacts/skills/:id/images/:id` | admin | see GET /api/builder/artifacts/agents/:id/images/:id |
| DELETE | `/api/builder/artifacts/skills/:id/images/:id` | admin | see GET /api/builder/artifacts/agents/:id/images/:id |

## Hub

| Method | Path | Min role | Description |
|---|---|---|---|
| POST | `/api/hub/publish` | owner |  |
| GET | `/api/hub/:id*` | member |  |
| POST | `/api/hub/:id*` | member | see GET /api/hub/:id* |
| PUT | `/api/hub/:id*` | member | see GET /api/hub/:id* |
| PATCH | `/api/hub/:id*` | member | see GET /api/hub/:id* |

## Templates

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/templates` | member |  |
| POST | `/api/templates/instantiate` | admin |  |
| GET | `/api/templates/teams` | member |  |
| GET | `/api/templates/:id` | member |  |

## Team Templates

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/team-templates` | member |  |
| POST | `/api/team-templates` | admin | see GET /api/team-templates |
| GET | `/api/team-templates/:id*` | member |  |
| DELETE | `/api/team-templates/:id*` | admin | see GET /api/team-templates/:id* |

## Governance / Workflows

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/governance/policy` | member | View governance policy _(declaration covers GET, PUT)_ |
| PUT | `/api/governance/policy` | admin | see GET /api/governance/policy |
| GET | `/api/teams/:id/workflows` | member |  |
| POST | `/api/teams/:id/workflows` | admin | see GET /api/teams/:id/workflows |
| GET | `/api/teams/:id/workflows/:id` | member |  |
| PUT | `/api/teams/:id/workflows/:id` | admin | see GET /api/teams/:id/workflows/:id |
| DELETE | `/api/teams/:id/workflows/:id` | admin | see GET /api/teams/:id/workflows/:id |
| GET | `/api/teams/:id/workflows/:id/roles` | member |  |
| GET | `/api/teams/:id/workflows/:id/runs` | member |  |
| POST | `/api/teams/:id/workflows/:id/runs` | admin | see GET /api/teams/:id/workflows/:id/runs |
| GET | `/api/workflow-runs/:id` | member |  |
| DELETE | `/api/workflow-runs/:id` | member | see GET /api/workflow-runs/:id |

## System

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/health` | member | Health check (returns `{ status, version, agents }`) _(declaration covers GET, POST, PUT, PATCH, DELETE, OPTIONS)_ |
| POST | `/api/health` | member | see GET /api/health |
| PUT | `/api/health` | member | see GET /api/health |
| PATCH | `/api/health` | member | see GET /api/health |
| DELETE | `/api/health` | member | see GET /api/health |
| OPTIONS | `/api/health` | member | see GET /api/health |
| GET | `/api/evolution/metrics` | member |  |
| GET | `/api/metrics/cost` | member |  |
| POST | `/api/system/emergency-stop` | admin |  |
| GET | `/api/system/status` | member |  |
| GET | `/api/browser/tab-ownership` | member |  |
| GET | `/api/automation/activity` | member |  |
| GET | `/api/terminal/session-ownership` | member |  |
| GET | `/api/system/storage` | member |  |
| GET | `/api/system/info` | member |  |
| GET | `/api/system/storage/orphans` | member |  |
| DELETE | `/api/system/storage/orphans` | owner | see GET /api/system/storage/orphans |
| GET | `/api/system/announcements` | member |  |
| POST | `/api/system/announcements` | admin | see GET /api/system/announcements |
| POST | `/api/system/open-path` | owner |  |
| POST | `/api/system/pick-directory` | member |  |

## Files

| Method | Path | Min role | Description |
|---|---|---|---|
| POST | `/api/files/check` | member |  |
| GET | `/api/files/preview` | member |  |
| GET | `/api/files/stat` | member |  |
| GET | `/api/files/stream` | member |  |
| GET | `/api/files/image` | member |  |
| POST | `/api/files/reveal` | member |  |
| POST | `/api/files/write` | owner |  |

## External Agents

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/external-agents` | admin |  |
| POST | `/api/external-agents/register` | admin |  |
| DELETE | `/api/external-agents/:id` | admin |  |

## Handled in route(), previously missing from this table

| Method | Path | Min role | Description |
|---|---|---|---|
| GET | `/api/auth/status` | member | System initialization status — tells the frontend whether to show Login or InitialSetup |
| POST | `/api/auth/init` | member |  |
| GET | `/api/unread` | member |  |
| POST | `/api/unread/:id*` | member |  |
| GET | `/api/settings/remote:id*` | owner |  |
| POST | `/api/settings/remote:id*` | owner | see GET /api/settings/remote:id* |
| GET | `/api/settings/coding-tools` | member |  |
| POST | `/api/settings/coding-tools` | admin | see GET /api/settings/coding-tools |
| GET | `/api/settings/coding-tools/detect` | member |  |
| POST | `/api/settings/oauth/device-code` | admin |  |
| GET | `/api/models/live/:id*` | member |  |
| GET | `/api/models/routing-candidates` | member |  |
| GET | `/api/models/suggested-assignments` | member |  |
| GET | `/api/llm/provider-catalog` | member |  |
| GET | `/api/sessions/has-any` | member |  |
| POST | `/api/sessions/stream/status` | member |  |
