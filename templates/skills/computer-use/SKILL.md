---
name: computer-use
description: Desktop automation with the DSH Computer Use MCP server.
---

# Computer Use (Desktop)

You can observe and operate desktop applications on this machine with the `cua` MCP tools:
`cua__cua_get_api_reference`, `cua__cua_run_code`, `cua__cua_reset`. The server runs one
process per agent; `cua_run_code` variables and app/window objects persist between calls.

> **Invocation (CLI gateway):** all `cua__*` tools are gateway tools, not native
> schemas. Use `markus tool skill use computer-use` first, then
> `markus tool describe cua__cua_get_api_reference` and
> `markus tool call cua__cua_get_api_reference --args-file -` (or `cua__cua_run_code`).


## Before any desktop action (mandatory)

1. Call `request_user_input` first: name the target application, the window, the actions you
   will take and the expected result. Do not call a `cua__*` action tool before the user
   confirms. If refused, stop — do not retry or look for another route.
2. Ask again if the target application or the requested action changes.
3. Destructive or irreversible actions (delete, submit, send, pay, change system settings)
   need a separate explicit confirmation before the program that performs them starts.
4. Never type passwords, tokens, 2FA codes or other secrets. Ask the user to do that step.
5. Only touch the applications named in the approved request. Never use Computer Use to click
   Markus' own approvals, task cards, dialogs or any UI that authorizes your own work.

## How to call

- Call `cua__cua_get_api_reference` once at the start of a conversation (again only if the
  reference left your context or a method is unfamiliar). It returns the `cua` API reference;
  read it before writing a program. Do not re-read it on every call (~3k tokens each time).
- Prefer the accessibility tree and `invoke(elementId)` over coordinates. Only use pixel
  coordinates after a fresh `getScreenshot()`. Element IDs are valid only for the latest tree.
- Put the whole action chain in ONE `cua__cua_run_code` program and finish with
  `inspect(...)` showing a final screenshot plus a short result. Avoid one action per call.
- Prefer background reads first: `getCapabilities()`, `getWindows()`, `getAccessibilityTree()`.
  Avoid `app.activate()` (focus stealing) unless the user approved it or the app needs it.
- `cua__cua_reset` clears variables, app/window handles and any running program. Use it when
  the state is broken, or when the task is finished; it does not change desktop apps.

## Failure handling

- `APP_ACCESS_DENIED` / `SESSION_LOCKED` / missing permissions: report the exact message and
  stop; do not work around it. On macOS the user must grant the `DSH Computer Use` helper
  Accessibility and Screen Recording in System Settings.
- If the server is unavailable, check `dsh --version` and that the `cua-mcp` profile starts.
  Do not install software or change settings without asking.
- No Linux support: this skill requires macOS 14+ or Windows 11.
