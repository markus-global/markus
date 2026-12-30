# Embedded browser — agent browser session / viewer / conversation context

> Scope: the **built-in (embedded) browser** in Markus desktop (`packages/desktop`),
> its tool surface (`chrome-devtools__*`), and how it shows up in `packages/web-ui`.
> Companion docs: [tool-system.md](./tool-system.md) (gateway & MCP tool routing),
> [concurrent-processing.md](./concurrent-processing.md) (per-session locking).

## The problem this replaces

Three different things used to be **one global object** (the right-panel state machine
+ the desktop's process-global `selectedPageId`):

| was conflated | what it really is | owner |
|---|---|---|
| the agent's page (native `WebContentsView`) | **execution resource** | the agent session |
| what the user is looking at | **viewer surface** | the user |
| the next chat message's `[right-panel]` chip | **conversation context** | that conversation |

Symptoms: an agent opening/navigating a page forced the user's right panel open and
switched their tab; closing a tab or overflowing the 10-tab pool destroyed the agent's
page; two sessions shared one "selected page"; a page's layout viewport changed depending
on whether the panel was visible; and the next message to *any* agent silently carried
whatever tab was on screen.

## Three layers

### 1. Agent Browser Session — execution resource (owner: agent session)

- Native pages are created by the desktop embedded host. Agent-created pages carry the
  `agent_page_` `browserId` prefix (`AGENT_PAGE_PREFIX`; desktop and web-ui each pin the
  literal in a test because the two packages share no runtime export). Popups opened from
  an agent page inherit the prefix.
- **Hidden by default.** The view is created with `setVisible(false)`; CDP tools
  (snapshot/screenshot/click/evaluate) work on hidden views.
- **The page owns its layout viewport.** Every `agent_page_*` slot has a `fixedViewport`
  (default 1280×800). `resize_page` / `emulate` (`Emulation.setDeviceMetricsOverride`)
  update it and it is authoritative. The display box (panel tab width) only feeds a fit
  scale — `window.innerWidth/Height` does **not** change when the user opens, resizes or
  closes the viewer. Hidden views park at the session viewport size (full-size capture),
  and the fixed viewport is applied from birth (an invisible `WebContentsView` lays out at
  0×0 in Electron — found live). UI-owned pages (`eb_*`, `rb_*`) keep the old behaviour
  (layout follows the display box).
- **Per-session ownership** (core, `packages/core/src/tools/browser-session.ts`): tools are
  wrapped per `agentId::sessionId`; every call gets the caller's own page injected as
  `_pageId`, and `pageId` / `_pageId` are resolved by one rule
  (`explicit pageId` → injected `_pageId` → undefined; desktop
  `embedded-browser-args.ts`). `list_pages` / `new_page` / `select_page` mark `[selected]`
  from the caller's page, never from a process-global "selected" page. Tabs owned by other
  sessions are reported as `OTHER SESSION TAB`, unowned (user) tabs as `SHARED TAB`.
- **No process-global fallback (2026-12-30).** A browser tool with neither an explicit
  `pageId` nor a session `_pageId` fails with `No page given for this session …`
  (`requireToolPageId()`); it never resolves to the desktop's global `selectedPageId`
  (shared by every session — two sessions would act on each other's page).
  `BrowserSessionManager.ensureCorrectPage` repoints `_pageId` to one of the session's OWN
  pages when the pointer is missing, so a session that owns pages always carries one.
  `formatPageList` marks `[selected]` only from the caller's page (no arg ⇒ nothing
  marked). `close_page`'s returned list marks the page the caller is on AFTER the
  close: `wrapClosePage` repoints the session to a remaining owned page and injects
  it as `_pageId` (nothing left ⇒ nothing marked); the desktop reads that pointer
  with `postClosePageId()`, never from the `pageId` that was just destroyed.
- **Lifecycle is not tied to any view.** Closing a right-panel tab / collapsing the panel /
  tab-pool eviction only unbinds (`LayoutContext` skips `browser.destroy` for
  `agent_page_*`; `hideAll({ keepAgent: true })` keeps agent views when the panel hides).
  Destruction happens only on the agent's `close_page`, the user's explicit "end page" in
  the lane, or session end.
- **An agent can only destroy what it created** (2026-12-30). `select_page` on a `SHARED
  TAB` claims the user's tab (consent to operate), but `close_page` on it only **releases**
  — `BrowserSessionManager.sharedClaimed` per owner; the destroy handler is never called
  and the user's tab stays open (message says `released it (NOT closed)`; `list_pages`
  marks it `YOUR TAB (claimed from the user — close_page only releases it)`). Pages created
  by `new_page` / auto-create are destroyed as before. **Claiming is consent to *operate*,
  and navigation is an operation** — `navigate_page` on a claimed tab is deliberately NOT
  blocked: it replaces that page's content like any other mutating call. The asymmetry is
  about *destruction* only (`close_page`). If the user's tab must stay where it is, open
  your own page with `new_page` instead of navigating theirs.

### 2. Browser Stage — viewer (owner: user; reuses the right-panel browser)

- The right-panel browser **is** the viewer. Agent page events never call
  `openRightPanel` (the old auto-mirror in `App.tsx` is gone); they only feed the
  *Agent browser* lane and unseen marks.
- The lane (Team header, desktop only) lists live agent pages with owner badge; clicking
  **View** opens the page as a normal right-panel `url` tab keyed by `browserId`
  (`agentPageToPanelPayload`). Dedupe = same `browserId` ⇒ same tab.
- **`present_page`** (built-in browser only): the agent asks the user to look; the UI shows
  a **non-blocking invite card** floating inside the chat column (absolute, light DOM —
  not under the native browser view). Accept (View) / dismiss. **There is no "always
  auto-open" switch** (removed 2026-12-30, Owner): every open is a user click, so an agent
  can never take over the panel on its own; the store persists nothing. The tool result
  says the request was delivered, not that the page was seen.
- **Destroying an agent page is guarded**: the lane's ✕ ("End this page") only opens a
  per-row confirmation (the agent loses the page and its next step fails) — Cancel keeps
  it; only Confirm calls `browser.destroy`. Closing the right-panel tab is never
  destructive (it only unbinds). The agent closes its own pages with `close_page` and is
  prompted to do so when done; session end closes leftovers.
- Agent page tabs are **never persisted** (`serializeBrowserTab` skips `agent_page_*`):
  the native `browserId` dies with the run; the lane rehydrates from
  `browser:list-pages` after a renderer reload — as a **reconcile** (pages absent from
  the snapshot — closed while the renderer reloaded — are dropped, with their invites),
  and again on every WS reconnect (owner badges via `tabOwnership()` too).
- The lane's owner badge is a link to that agent's chat (`navBus.navigate(PAGE.TEAM,
  { agentId })`) when ownership is known. Keyboard: ArrowUp/Down cycle the menu items,
  Escape closes the menu / cancels a pending end-page confirm.
- `unseen` only lights when a page's **URL actually changes** (first-load
  loading/loaded for the URL already recorded does not).
- **Desktop only.** On mobile (and narrow Electron layouts judged mobile) neither the lane
  nor invites render (`!isMobile` gates) and `App.tsx` does not register the
  agent-browser listeners or hydrate the lane. Plain web builds have no
  `window.markusDesktop` bridge at all.

### 3. Conversation Context — explicit only (owner: conversation)

- The old "current right-panel tab auto-attaches to the next message"
  (`buildPanelChatContext` → `extraContext` → `appendContextToOutgoing`) is **removed**.
- Context comes only from an explicit user action: selection / "add to chat" / the URL
  tab's pin button → an ordinary chip in the current view's draft (per-conversation draft
  memory, removable). Panel state is never a context source.

## Wire contracts

| contract | where | note |
|---|---|---|
| `browserId` prefix `agent_page_` / `AGENT_PAGE_PREFIX` | desktop `embedded-browser-layout.ts`, web-ui `lib/agentBrowser.ts` | pinned on both sides by tests |
| page events carry `origin: 'agent' \| 'ui'` | desktop `emitPageEvent` (single choke point), preload, `env.d.ts` | renderer branches on `origin`, not ad-hoc string checks |
| `browser:list-pages` IPC | preload `browser.listPages()` | hydrate lane after renderer reload |
| `browser:presentation-request` IPC | preload `browser.onPresentationRequest()` | payload `{browserId, pageId, url, title, reason?}` |
| `browser:hide-all` accepts `{keepAgent?: boolean}` | ipc-handlers → `hideAllEmbeddedBrowsers(opts)` | right-panel hide paths pass `keepAgent: true` |
| `present_page` descriptor | core `markus-browser-mcp.ts` `TOOL_DESCRIPTORS` | `EMBEDDED_ONLY_TOOLS`; `chooseChromeDevtoolsBackend()` gives one unsupported message for extension/npx |
| `present_page` handler | desktop `embedded-browser-backend.ts` → `presentEmbeddedBrowser()` | `ok:false` when window/renderer/send fails |
| `pageId` must be a number | desktop `pageIdTypeError()` in `embedded-browser-args.ts` | a string `"5"` yields "pageId must be a number …" — never "Page 5 not found" (which `browser-session.ts` would mis-read as stale → "closed externally") |
| `select_page` / `list_pages` `[selected]` | `formatPageList(callersPageId(args))` | per-caller page, no global side effect |

## Invariants pinned by tests

- desktop: `embedded-browser-layout.test.ts` (origin, fit scale, fixed metrics, hidden
  park size, `keepAgent`, from-birth apply), `embedded-browser-args.test.ts` (`pageId` vs
  `_pageId`), `packages/core/test/embedded-browser-host.test.ts` (backend routing,
  descriptor↔backend dispatch, `present_page` wording).
- web-ui: `lib/agentBrowser.test.ts` (lane state machine, invites, no auto-open / no
  persistence, ownership cache), `components/AgentBrowser.test.tsx` (lane/invite DOM, view opens
  the right-panel tab, mobile gating source invariant),
  `contexts/LayoutContext.agentBrowser.test.tsx` (closing an `agent_page_*` tab never
  calls `browser.destroy`; `eb_*` still does; hide paths pass `keepAgent`; agent tabs not
  persisted).
- prompts: `templates/skills/chrome-devtools/SKILL.md` ("Built-in browser" section),
  `markus-browser-mcp.ts` descriptions, `browser-session.ts` session-end reminder.
