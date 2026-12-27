# Builder asset page: built-in team templates leak into "My Creations"

Date: 2026-12-27
Area: `packages/org-manager` (builder service + builder routes), `packages/core` (package tool wiring), `packages/web-ui` (locale copy)

## Phenomenon

The asset page (Builder → "我的创作" tab) listed five team cards that are not user
assets: *Startup All-in-One*, *Research Lab*, *Development Squad*, *Engineering Pod*,
*Content Creation Team*. They are the team templates shipped with the product under
`templates/teams/` (path shown on the card: `…/templates/teams/<name>`), not anything
under `~/.markus/builder-artifacts/`.

Owner decision (same day): built-in team templates must not show on this page; every
other artifact (local builder-artifacts, incl. agent-authored / Hub-downloaded ones)
stays. The tab is renamed 「我的创作」 → 「我的资产」.

## Root cause (R2 — one function answering two questions)

`BuilderService.listArtifacts()` merged two different sets into one list:

1. artifacts under `~/.markus/builder-artifacts/` (the user's assets), and
2. the built-in team templates in `templates/teams/` — added in 6671d9060 so that
   `package_list` can discover installable built-in team templates
   (`package_install(type:"team", name)` falls back to that directory by name).

`GET /api/builder/artifacts` (consumed only by the asset page) called the same
`listArtifacts()`, so the built-in templates came back as if they were user creations.
An earlier fix (3db05b2e5) deleted the builtin merge entirely; 6671d9060 re-added it
for `package_list` and re-exposed it on the HTTP route.

## Design

- `listArtifacts(type?, opts?: { includeBuiltin?: boolean })`: **default excludes
  built-in team templates** — the function's default answer is "the user's assets".
- `package_list` wiring in `packages/core/src/agent-manager.ts` passes
  `{ includeBuiltin: true }` (the only caller that needs installable templates).
- `GET /api/builder/artifacts` keeps calling `listArtifacts()` → user assets only.
- UI copy: 「我的创作」 → 「我的资产」 (zh-CN) and the equivalents in the other
  locales; the settings blurb that names the tab is updated too.

## Test plan

- `builder-service.test.ts`: `listArtifacts('team')` must NOT contain a built-in
  template; `listArtifacts('team', { includeBuiltin: true })` must (the contract
  `package_list` relies on).
- Route-level (`api-server` test harness): with a built-in templates directory set,
  `GET /api/builder/artifacts` must not return any `source: 'builtin'` row, while
  local artifacts are still returned.
- Both tests must fail against the pre-fix implementation.

## Boundaries

- Built-in templates remain reachable: Team Store reads `/api/team-templates` and
  deploys members through `/api/agents`; agents still see them via `package_list`
  and can `package_install` them by name (unchanged).
- Local artifacts created by agents or downloaded from the Hub stay visible on the
  page (Owner's call) — this change does not introduce an ownership filter.
