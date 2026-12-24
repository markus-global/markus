# Vendored DSH CLI boot layer

Unmodified files from `@deepseek-ai/dsh@0.3.0-rc.4` (MIT, see `LICENSE`):

- `lib/bin.js` and its hashed implementation chunks (`bin-*.js`) — CLI entry
- `lib/profile-boot.js` and its hashed implementation chunk — profile boot
- `package.json` — package identity/version used as the install anchor

These files are the small CLI boot layer. The actual Computer Use MCP
dependencies (the `@deepseek-ai/dsh-cua-mcp@0.3.0-rc.4` closure) are installed
by `scripts/prepare-dsh-cua-runtime.mjs` at build time into
`<runtime>/node_modules`, so the packaged Markus Desktop app does not need a
global `dsh` installation or a separate Node binary. The launcher runs this
layer through Electron 44.11.5's embedded Node 24.22.3 (`ELECTRON_RUN_AS_NODE`);
that pair is in `node-addon-require-builtin`'s exact runtime fingerprint list.

Do not edit these files by hand. To upgrade, bump the pinned version in
`scripts/prepare-dsh-cua-runtime.mjs` and copy the matching `lib/` + `package.json`
from the published `@deepseek-ai/dsh` package of that release.
