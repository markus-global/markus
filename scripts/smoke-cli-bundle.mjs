#!/usr/bin/env node
/**
 * Bundled CLI smoke (PR #600 review V4).
 *
 * `packages/desktop/src/cli-shim.test.ts` installs a shim over a FAKE app tree —
 * it never runs the real bundle that Desktop ships. This script executes the
 * actual artifact (`packages/cli/dist/markus.mjs`, i.e. what `bin.markus` and
 * `app.asar/dist/markus.mjs` point at) against a local stub gateway, and
 * cross-checks the packaging wiring (desktop build.mjs copy + electron-builder
 * files/asarUnpack) so "Desktop ships `markus tool`" cannot drift silently.
 *
 * Run after: pnpm --filter @markus-global/cli build:bundle
 *   node scripts/smoke-cli-bundle.mjs          (exit 0 = all checks passed)
 *   MARKUS_CLI_BUNDLE=/abs/path/markus.mjs ... (use an alternate artifact)
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { isBuiltin } from 'node:module';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cliBundle = process.env.MARKUS_CLI_BUNDLE
  ? resolve(process.env.MARKUS_CLI_BUNDLE)
  : join(repoRoot, 'packages/cli/dist/markus.mjs');
const desktopBuild = join(repoRoot, 'packages/desktop/build.mjs');
const electronBuilderYml = join(repoRoot, 'packages/desktop/electron-builder.yml');
const desktopPkg = JSON.parse(readFileSync(join(repoRoot, 'packages/desktop/package.json'), 'utf8'));

const TOKEN = 'smoke-token';
// Long enough that a slow CI box (node boot of the 23 MB bundle is ~0.5 s) still
// sees the client abort well before the stub handler answers.
const SLOW_CALL_DELAY_MS = 2000;

let failed = 0;
function check(name, ok, detail = '') {
  if (ok) {
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function newestMtimeMs(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestMtimeMs(p));
    else newest = Math.max(newest, statSync(p).mtimeMs);
  }
  return newest;
}

// ── 1. packaging wiring ────────────────────────────────────────────────────
function checkPackaging() {
  console.log('\nPackaging wiring (Desktop bundle)');
  if (!existsSync(cliBundle)) {
    check('bundle exists', false, `${cliBundle} missing — run pnpm --filter @markus-global/cli build:bundle`);
    return false;
  }
  const bundleSize = statSync(cliBundle).size;
  check('bundle is a real artifact (>5 MB)', bundleSize > 5 * 1024 * 1024, `${bundleSize} bytes`);
  const bundleSrc = readFileSync(cliBundle, 'utf8');
  check('bundle starts with the node shebang', bundleSrc.startsWith('#!/usr/bin/env -S node'));

  // Stale-bundle guard: the artifact must not predate the CLI sources it was built from.
  const newestSrc = newestMtimeMs(join(repoRoot, 'packages/cli/src'));
  check(
    'bundle is newer than packages/cli/src (not stale)',
    statSync(cliBundle).mtimeMs >= newestSrc,
    `bundle=${statSync(cliBundle).mtime.toISOString()} newestSrc=${new Date(newestSrc).toISOString()}`,
  );
  for (const marker of ['MARKUS_AGENT_TIMEOUT_MS', 'orphan execution', '--timeout <ms>']) {
    check(`bundle contains current tool.ts marker: ${marker}`, bundleSrc.includes(marker));
  }

  // Only `ws` is statically imported from the bundle (everything else is bundled or dynamic).
  const bareImports = [...new Set(
    [...bundleSrc.matchAll(/^import\s[^;]*?\sfrom\s+["']([^"']+)["'];?$/gm)]
      .map((m) => m[1])
      .filter((s) => !s.startsWith('node:') && !s.startsWith('.') && !s.startsWith('/') && !isBuiltin(s)),
  )];

  const yml = readFileSync(electronBuilderYml, 'utf8');
  const asarUnpackBlock = yml.split(/^asarUnpack:\s*$/m)[1]?.split(/^\S/m)[0] ?? '';
  const filesBlock = yml.split(/^files:\s*$/m)[1]?.split(/^\S/m)[0] ?? '';
  check('electron-builder files include dist/**/*', filesBlock.includes('dist/**/*'));
  check('electron-builder asarUnpack lists dist/markus.mjs', asarUnpackBlock.includes('- dist/markus.mjs'));
  check('electron-builder asarUnpack lists dist/templates/**', asarUnpackBlock.includes('- dist/templates/**'));
  check('electron-builder asarUnpack lists dist/docs/**', asarUnpackBlock.includes('- dist/docs/**'));
  check(
    'electron-builder asarUnpack lists dist/markus-browser-extension.zip',
    asarUnpackBlock.includes('- dist/markus-browser-extension.zip'),
  );
  for (const pkg of bareImports) {
    check(
      `static import "${pkg}" is a desktop production dependency`,
      Object.prototype.hasOwnProperty.call(desktopPkg.dependencies ?? {}, pkg),
    );
    check(
      `static import "${pkg}" is unpacked from the asar (node_modules/${pkg}/**)`,
      asarUnpackBlock.includes(`node_modules/${pkg}/**`),
    );
  }

  // Desktop build.mjs must copy the CLI bundle into dist/markus.mjs.
  const buildSrc = readFileSync(desktopBuild, 'utf8');
  check("desktop build.mjs reads '../cli/dist/markus.mjs'", buildSrc.includes("'../cli/dist/markus.mjs'"));
  check("desktop build.mjs writes 'dist/markus.mjs'", buildSrc.includes("'dist/markus.mjs'"));
  return true;
}

// ── 2. stub gateway ────────────────────────────────────────────────────────
function startStub() {
  const state = { requests: [], callHandlersCompleted: 0, lastCallCompletedWall: 0 };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://stub.local');
      const bodyText = Buffer.concat(chunks).toString('utf8');
      state.requests.push({
        method: req.method,
        path: url.pathname,
        query: url.search,
        auth: req.headers['authorization'] ?? null,
        body: bodyText,
      });
      const json = (status, value) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (url.pathname === '/api/agent-tools/list') {
        json(200, { tools: [{ name: 'stub_tool', description: 'stubbed gateway tool' }], count: 1 });
        return;
      }
      if (url.pathname === '/api/agent-tools/call') {
        let parsed = {};
        try { parsed = JSON.parse(bodyText); } catch { /* keep {} */ }
        // Deliberately slow: models an approval-gated tool blocked on a human.
        setTimeout(() => {
          state.callHandlersCompleted += 1;
          state.lastCallCompletedWall = Date.now();
          try {
            json(200, { ok: true, result: { echo: parsed.args ?? null }, durationMs: SLOW_CALL_DELAY_MS });
          } catch { /* client already gone (observed orphan) */ }
        }, SLOW_CALL_DELAY_MS);
        return;
      }
      json(404, { error: `stub: no route for ${url.pathname}` });
    });
  });
  return new Promise((resolveStart) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveStart({ server, state, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 3. runtime checks against the real bundle ──────────────────────────────
async function main() {
  const ok = checkPackaging();
  if (!ok) {
    console.log('\nFAILED (missing bundle)');
    process.exit(1);
  }

  const { server, state, url } = await startStub();
  const home = mkdtempSync(join(tmpdir(), 'markus-cli-smoke-'));
  // Async spawn (NOT spawnSync): the stub gateway lives in this process, so blocking
  // the event loop would deadlock the child's fetch until the kill timeout.
  const runCli = (args, extraEnv = {}) => new Promise((resolveRun) => {
    const child = spawn(process.execPath, [cliBundle, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Minimal env: host MARKUS_* vars (and ~/.markus/.env) must not leak into the smoke.
      env: { PATH: process.env.PATH, HOME: home, ...extraEnv },
    });
    let stdout = '';
    let stderr = '';
    let timeoutMsgWall = null;
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => {
      stderr += d;
      if (timeoutMsgWall === null && stderr.includes('timed out after')) timeoutMsgWall = Date.now();
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolveRun({ status, signal, stdout, stderr, timeoutMsgWall });
    });
  });

  try {
    console.log('\nRuntime (node dist/markus.mjs against stub gateway)');

    const help = await runCli(['tool', '--help']);
    check('tool --help exits 0', help.status === 0, `status=${help.status}`);
    check('tool --help documents the timeout + orphan-execution contract',
      help.stdout.includes('orphan execution') && help.stdout.includes('MARKUS_AGENT_TIMEOUT_MS'));
    check('skill import --help documents server-cwd path resolution',
      (await runCli(['tool', 'skill', 'import', '--help'])).stdout.includes('SERVER process'));

    // (a) list via MARKUS_AGENT_ENDPOINT + bearer token
    const list = await runCli(['tool', 'list'], { MARKUS_AGENT_ENDPOINT: url, MARKUS_AGENT_TOKEN: TOKEN });
    let parsedList = null;
    try { parsedList = JSON.parse(list.stdout); } catch { /* asserted below */ }
    check('tool list exits 0', list.status === 0, `status=${list.status} stderr=${list.stderr.trim()}`);
    check('tool list prints the stub catalog', parsedList?.count === 1 && parsedList?.tools?.[0]?.name === 'stub_tool', list.stdout.slice(0, 200));
    const listReq = state.requests.find((r) => r.path === '/api/agent-tools/list');
    check('stub saw GET /api/agent-tools/list with the bearer token', listReq?.method === 'GET' && listReq?.auth === `Bearer ${TOKEN}`, JSON.stringify(listReq));

    // (b) MARKUS_API_URL is reachable in the real bundle (no --server, no MARKUS_AGENT_ENDPOINT)
    const before = state.requests.length;
    const viaApiUrl = await runCli(['tool', 'list'], { MARKUS_API_URL: url, MARKUS_AGENT_TOKEN: TOKEN });
    check('MARKUS_API_URL drives the endpoint when --server is absent', viaApiUrl.status === 0 && state.requests.length === before + 1,
      `status=${viaApiUrl.status} stderr=${viaApiUrl.stderr.trim()}`);

    // (c) explicit --server wins over MARKUS_API_URL (dead URL → cannot reach, stub untouched)
    const beforeFlag = state.requests.length;
    const viaFlag = await runCli(['--server', 'http://127.0.0.1:1', 'tool', 'list'], { MARKUS_API_URL: url, MARKUS_AGENT_TOKEN: TOKEN });
    check('explicit --server overrides MARKUS_API_URL', viaFlag.status === 1 && state.requests.length === beforeFlag && viaFlag.stderr.includes('cannot reach'),
      `status=${viaFlag.status} stderr=${viaFlag.stderr.trim()}`);

    // (d) no token → exit 4, nothing sent
    const beforeNoToken = state.requests.length;
    const noToken = await runCli(['tool', 'list'], { MARKUS_AGENT_ENDPOINT: url });
    check('missing token exits 4 without touching the gateway',
      noToken.status === 4 && state.requests.length === beforeNoToken && noToken.stderr.includes('no agent token'),
      `status=${noToken.status} stderr=${noToken.stderr.trim()}`);

    // (e) tool call with NO --timeout waits out a slow (approval-like) response
    const slowCall = await runCli(['tool', 'call', 'stub_tool', '--args', '{"a":1}'], { MARKUS_AGENT_ENDPOINT: url, MARKUS_AGENT_TOKEN: TOKEN });
    let callParsed = null;
    try { callParsed = JSON.parse(slowCall.stdout); } catch { /* asserted below */ }
    check('tool call without --timeout waits for a slow gateway response', slowCall.status === 0 && callParsed?.echo?.a === 1,
      `status=${slowCall.status} stdout=${slowCall.stdout.trim()} stderr=${slowCall.stderr.trim()}`);

    // (f) --timeout aborts the CLIENT only; the server handler still runs to completion (orphan execution)
    const completedBefore = state.callHandlersCompleted;
    const timedOut = await runCli(['tool', 'call', 'stub_tool', '--args', '{"a":2}', '--timeout', '150'], { MARKUS_AGENT_ENDPOINT: url, MARKUS_AGENT_TOKEN: TOKEN });
    check('--timeout exits 1 with the timeout message', timedOut.status === 1 && timedOut.stderr.includes('timed out after 150ms') && timedOut.stderr.includes('orphan execution'),
      `status=${timedOut.status} stderr=${timedOut.stderr.trim()}`);
    // Wait for the in-flight stub handler to finish and confirm it completed regardless of the abort.
    for (let i = 0; i < 100 && state.callHandlersCompleted === completedBefore; i++) await sleep(50);
    check('server-side handler completed after the client aborted (orphan execution)', state.callHandlersCompleted === completedBefore + 1,
      `completed=${state.callHandlersCompleted} expected=${completedBefore + 1}`);
    // The abort message must land WHILE the server handler is still pending (client gave
    // up early — measured on stderr arrival in wall-clock terms, not on process exit:
    // Node keeps the aborted socket's teardown around for a moment after the abort).
    check('--timeout fired while the server handler was still pending',
      timedOut.timeoutMsgWall !== null && timedOut.timeoutMsgWall < state.lastCallCompletedWall - 200,
      `msgWall=${timedOut.timeoutMsgWall} handlerCompletedWall=${state.lastCallCompletedWall}`);
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }

  if (failed > 0) {
    console.log(`\nFAILED — ${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nOK — bundled CLI smoke passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
