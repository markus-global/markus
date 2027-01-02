<p align="center">
  <img src="logo.png" width="150" alt="Markus" />
</p>

<h1 align="center">Markus</h1>

<p align="center">
  <strong>An open-source AI workforce you run yourself.</strong><br />
  Give it a goal in plain language — it builds the team, splits the work, and reports back.
</p>

<p align="center">
  <a href="https://github.com/markus-global/markus/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/markus-global/markus/ci.yml?branch=main&label=CI" alt="CI status" />
  </a>
  <a href="https://github.com/markus-global/markus/releases">
    <img src="https://img.shields.io/github/v/release/markus-global/markus?label=stable" alt="Latest stable version" />
  </a>
  <a href="https://github.com/markus-global/markus/stargazers">
    <img src="https://img.shields.io/github/stars/markus-global/markus?style=flat" alt="GitHub stars" />
  </a>
  <a href="https://github.com/markus-global/markus/blob/main/LICENSE">
    <img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache-2.0" />
  </a>
</p>

<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">中文</a>
</p>

<p align="center">
  <img src="docs/images/dashboard-preview.gif" width="840" alt="The Markus dashboard: agents planning, working, reviewing and delivering" />
</p>

---

*For people who want an AI team, not a chatbot.*

---

## Watch it work

```
You     I need a competitive analysis and a go-to-market plan.

Markus  ▸ requirement created
        ▸ team assembled — 3 roles, 3 tasks, 2 dependencies

            Research Lead       competitor scan     reviewer: Senior Researcher
            Senior Researcher   market sizing       reviewer: Research Lead
            Content Director    go-to-market plan   blocked by the two above

        08:41  two tasks start in parallel, each in its own workspace
        09:12  competitor scan delivered → peer review → one revision requested
        09:26  revision delivered → approved
        09:30  go-to-market plan unblocked, starts automatically
        09:58  three deliverables on the board, you get one notification
```

---

## One copilot is an intern. You need a company.

A copilot is brilliant at one task, remembers nothing tomorrow, and grades its own homework. The
work that actually matters — a quarter of research, a product launch, a codebase that grows — is
not one task.

|                      | A single copilot            | Markus                                          |
| -------------------- | --------------------------- | ----------------------------------------------- |
| **Scale**            | One task at a time          | Specialists running in parallel                 |
| **Memory**           | Gone when the session ends  | Persists, consolidates, and compounds            |
| **Initiative**       | Waits for your prompt       | Patrols its own task board, around the clock     |
| **Quality**          | "Done" is self-reported     | A peer reviews and gates every delivery          |
| **Visibility**       | N tabs, N windows           | One board, one audit trail                       |
| **Where it runs**    | Someone else's cloud        | Your machine, your keys, your data               |

**Models and skills:** bring your own provider — Anthropic, OpenAI, Google, xAI, DeepSeek, Qwen,
Kimi, MiniMax, Groq, Mistral, Z.AI, Fireworks, OpenRouter and more, or a local model via Ollama —
and skills in both directions: import from skills.sh, SkillHub, OpenClaw (including SOUL),
AgentScope or any MCP server, export your own back.

---

## What's inside

**A company, not a chat.** You talk to your Secretary. It turns an outcome into a *requirement*
you approve, splits it into *tasks* with an owner and a *reviewer*, tracks them against
*milestones*, and records every delivery as a *deliverable*. Nothing is "done" because an agent
says so — a peer reviews it, and a change request sends the task back. Anything destructive or
outward-facing waits behind an *approval* from you.
[Work hierarchy](docs/architecture/work-hierarchy.md) · [State machines](docs/architecture/state-machines.md)

**Always on, never spinning.** Every signal — a chat message, a review verdict, a wake timer —
is a mailbox item with an owner and a priority; each agent runs its own clock. Between jobs an
agent *rests on a deadline* (`rest`), so nothing sleeps forever, and the wake is a patrol: it
reads its own checklist, looks around, goes back to rest. Recurring work is a *scheduled task*
(every N, or cron). One arbiter watches liveness, so a stuck agent is noticed and restarted
rather than left silent.
[Mailbox & attention](docs/architecture/mailbox-system.md) · [Agent runtime](docs/architecture/agent-runtime.md)

**Memory that compounds.** One table of evidence-backed *facts*; everything you read is a view
of it — the curated knowledge notes, the per-agent notebook, the claims directory. Sessions
distil into procedures and conclusions, and recall is budgeted so the prompt stays small.
[Facts](docs/architecture/facts.md) · [Memory system](docs/architecture/memory-system.md) · [Learning loop](docs/architecture/learning-loop.md)

**A real tool surface.** 100+ built-in tools behind one gateway: files and shell (persistent
terminal sessions), web search and fetch, code tools, office documents (docx / xlsx / pptx /
pdf), image, video and speech, and browser automation through the embedded browser and the
Chrome extension. Agents call all of it through `markus tool` — the same gate you can script.
Add MCP servers, or skills from the ecosystems above.
[Tool system](docs/architecture/tool-system.md) · [Skill ecosystem](docs/guides/skill-ecosystem.md)

**Bring your own models.** Per-agent model choice, capability routing (vision, image
generation, speech, text), reasoning effort, and a prompt built in three tiers so the prefix
cache actually hits — usage shows the cache reads.
[Prompt tiers & caching](docs/architecture/prompt-engineering.md) · [Context assembly](docs/architecture/context-assembly.md)

**Where you talk to it.** The desktop app (bundled runtime, embedded browser and terminal,
auto-update), the web UI, or Slack / Feishu / WhatsApp / Telegram / Discord. Team chat and group
chats for agents and you; notifications that carry the decision they need; remote access from
another machine.
[Messaging gateway](docs/architecture/messaging-gateway.md) · [Remote access](docs/architecture/remote-access.md)

**The Hub.** Community-published agents, teams and skills — search and install from the app.

---

## 🚀 Quickstart

**The desktop app is the recommended way in.** It brings its own runtime *and* its own browser,
so there is no Node.js to install, no terminal, and nothing to open afterwards.

| Platform | Installer |
| --- | --- |
| **macOS** — Apple Silicon or Intel | `Markus-….dmg` |
| **Windows** — x64 | `Markus-Setup-….exe` |
| **Linux** — x64 | `Markus-….AppImage` (also `.deb`, `.tar.gz`) |

Download from **[markus.global](https://www.markus.global)** or
**[GitHub Releases](https://github.com/markus-global/markus/releases/latest)** — the same files
either way.

Then open the app and give your Secretary something real to do:

> *"We're launching in Europe next quarter. Research the market, size it, and draft a launch plan."*

You watch, steer, and approve.

<details>
<summary><strong>Prefer a server, a VPS, or a machine with no desktop?</strong></summary>

The CLI runs the same thing and serves the UI in your browser at <http://localhost:8056>.

```bash
# Linux / macOS — installs a runtime too if Node.js is missing
curl -fsSL https://markus.global/install.sh | bash && markus start

# Anywhere with Node.js 22+
npm install -g @markus-global/cli && markus start
```

Either path needs a modern browser to open the UI.
</details>

No database to install, no cloud account to create: SQLite and the UI ship with the app.

<sub>Working from source instead? See [CONTRIBUTING.md](CONTRIBUTING.md).</sub>

---

## What people put it to work on

- **Research and analysis** — competitor scans, market sizing, due diligence, with sources cited.
- **Content operations** — one brief becomes an article, a thread, a newsletter and a short-video script.
- **Software** — this repository is built this way (see below).
- **Standing watch** — daily scans, price and risk monitoring, inbox triage. The kind of work that is mostly "check, then report" runs unattended and wakes you only when something actually changed.

---

## It builds itself

Markus is developed on Markus. The issues, requirements, task assignments, peer reviews and
release notes in this repository run through a Markus organization — the same product you
download. Bugs its own agents find get fixed by its own agents and merged by a human.

It is the most honest benchmark we have: if it could not ship itself, you should not trust it to
ship your work.

---

## Under the hood

A TypeScript monorepo, ten workspace packages: `core` (agent runtime, context engine, facts),
`org-manager` (REST + WebSocket API and governance), `storage` (SQLite), `web-ui` (React
dashboard), `desktop` (Electron app), `cli`, `comms` (Slack, Feishu, WhatsApp, Telegram,
Discord), `remote` (remote access), `chrome-extension` and `shared` — with browser automation
(embedded browser + extension) and agent-to-agent messaging built in.

The internals are documented properly — start at the **[documentation index](docs/README.md)**:

| | |
| --- | --- |
| [Architecture](docs/architecture/architecture.md) | How the pieces fit, and why |
| [Agent runtime](docs/architecture/agent-runtime.md) · [Mailbox & attention](docs/architecture/mailbox-system.md) · [Context assembly](docs/architecture/context-assembly.md) | What an agent is, what wakes it, what it sees |
| [Facts](docs/architecture/facts.md) · [Memory](docs/architecture/memory-system.md) · [Learning loop](docs/architecture/learning-loop.md) | What it remembers, and how that compounds |
| [Tools](docs/architecture/tool-system.md) · [Work hierarchy](docs/architecture/work-hierarchy.md) · [State machines](docs/architecture/state-machines.md) | What it can do, and what it owes you |
| [API reference](docs/api/reference.md) · [User guide](docs/guides/guide.md) | Build against it, or just use it |
| [Engineering records](docs/records/) | Dated audits and post-mortems, published unfiltered |

---

## 💬 Community

- **GitHub Discussions** — questions, show & tell, case studies: <https://github.com/markus-global/markus/discussions>
- **Blog** — tutorials and product notes: <https://markus.global/blog>
- **Discord** — real-time help with users and contributors — *coming soon*
- **微信群** — 中文用户交流群，内测与贡献支持（建设中）

All channels follow our [Code of Conduct](CODE_OF_CONDUCT.md). Community details are in
[docs/guides/community.md](docs/guides/community.md).

---

## Contributing

```bash
pnpm install && pnpm build
pnpm dev          # API + web UI in dev mode
pnpm test         # unit + integration tests
pnpm typecheck    # TypeScript, all packages
pnpm lint         # ESLint
```

- [Good first issues](https://github.com/markus-global/markus/labels/good%20first%20issue) — small, well-scoped, mentored
- [Help wanted](https://github.com/markus-global/markus/labels/help%20wanted) — things the community needs
- [Bug reports](https://github.com/markus-global/markus/issues) — with a repro, ideally

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full workflow.

Markus is **pre-1.0** and moving quickly, so minor releases can contain breaking changes — the
current stable version is always on
[GitHub Releases](https://github.com/markus-global/markus/releases/latest). That is precisely why
feedback, issues and pull requests are most valuable right now.

---

## License

Markus is dual-licensed:

- **Open source** — [Apache-2.0](LICENSE). Use it, modify it, self-host it, ship it commercially.
- **Commercial** — [available](LICENSE-COMMERCIAL.md) for teams that need support, indemnification, OEM embedding or custom terms.

Skills shared through the Hub keep their own licenses (usually MIT).

---

<p align="center">
  <a href="https://www.markus.global">Website</a> ·
  <a href="https://markus.global/blog">Blog</a> ·
  <a href="https://github.com/markus-global/markus/discussions">Discussions</a> ·
  <a href="https://github.com/markus-global/markus/issues">Issues</a>
</p>

<p align="center">
  <sub>Markus — where AI agents work as a team</sub>
</p>
