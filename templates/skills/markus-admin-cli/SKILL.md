---
name: markus-admin-cli
description: Minimal Markus operator CLI — lifecycle, diagnostics, emergency stop, and version/update.
---

# Markus operator CLI

> The human CLI is intentionally minimal. Business operations (tasks, projects,
> requirements, memory, skills, …) use the `markus tool` gateway via
> `shell_execute` or the Web UI. The old human business-CRUD commands were
> removed; do not tell a user to run `markus task`, `markus agent`,
> `markus model`, `markus auth`, etc.

## Agent-facing gateway (default)

```bash
markus tool list
markus tool describe task_create
markus tool call task_create --args-file -
markus tool skill list
markus tool skill use <name>
```

Use these from `shell_execute`. They use the per-agent token that
`shell_execute` injects (`MARKUS_AGENT_TOKEN`); there is no need to pass
credentials on the command line.

## Human operator commands

The top-level human surface is:

```bash
markus start          # Start the server (first run auto-initializes; --setup to rerun)
markus init           # Setup wizard
markus doctor         # Diagnose configuration / environment
markus update         # Update the installed CLI
```

`admin` is intentionally hidden and is only for break-glass / self-host
operations:

```bash
markus admin system status --json
markus admin system version --json
markus admin system update
markus admin system emergency-stop
markus admin supervise
```

Use a hidden admin command only when a human explicitly asks for that operation.
Normal agent work goes through `markus tool`, not the human lifecycle CLI.

## Removed commands

`markus model`, `markus models`, `markus auth`, `markus agent`, `markus task`,
`markus requirement`, `markus project`, `markus skill` (the human skill file
importer/exporter), and `markus install` are no longer registered. Model,
credential and provider settings belong in the Web UI Settings or environment;
platform work is done with `markus tool`.
