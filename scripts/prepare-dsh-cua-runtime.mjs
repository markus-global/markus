#!/usr/bin/env node
/**
 * Assemble the minimal DeepSeek Harness Computer Use runtime shipped with
 * Markus Desktop (and optionally the CLI bundle).
 *
 * The published `@deepseek-ai/dsh` CLI drags its full profile/dependency tree
 * (hundreds of MB). Computer Use only needs `@deepseek-ai/dsh-cua-mcp` plus the
 * small CLI boot layer — the latter is vendored under
 * templates/skills/computer-use/vendor/dsh-cli (same pinned release, MIT).
 *
 * Markus Desktop runs Electron 44.11.5, whose embedded Node 24.22.3 is accepted
 * by both @deepseek-ai/dsh's engines ("^24.22.3 || >=26.13.1") and the native
 * node-addon-require-builtin runtime fingerprint used by DSH's profile loader.
 * The launcher therefore runs the DSH CLI through ELECTRON_RUN_AS_NODE and no
 * separate Node binary is shipped.
 *
 * Output layout:
 *   <target>/node_modules/...                 @deepseek-ai/dsh-cua-mcp closure (npm ci --omit=dev)
 *   <target>/dsh-cli/run.mjs + lib/...        vendored DSH CLI boot layer (install anchor)
 *   <target>/.markus-dsh-cua.json             cache marker
 *
 * macOS permissions are attributed to the signed helper `.app`, so the DSH
 * helper is rebranded to `Markus Computer Use.app` (`com.markus.computer-use`) with the Markus icon
 * after install to avoid users confusing it with a separately installed DSH
 * helper. Its Info.plist, the DSH provider lookup name, and the helper's
 * Application Support directory literal (`Markus Desktop/Computer Use`) are
 * patched, then the helper is re-signed (ad-hoc here; electron-builder
 * re-signs nested code with the release identity when a certificate is configured).
 *
 * The skill launcher searches `<skillDir>/../../../dsh-cua` (desktop layout)
 * and env MARKUS_CUA_RUNTIME. Keeping this as a build step means no global
 * `dsh` installation is required by end users.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DSH_CUA_RUNTIME_VERSION = '0.3.0-rc.4';
export const DSH_CLI_VERSION = '0.3.0-rc.4';
/** Bump when the runtime layout changes (8 = event-based cua_activity MCP tool). */
export const RUNTIME_LAYOUT_VERSION = 8;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR_DIR = join(REPO_ROOT, 'templates', 'skills', 'computer-use', 'vendor', 'dsh-cli');
const MARKUS_ICON_PNG = join(REPO_ROOT, 'packages', 'desktop', 'build', 'icon.png');
const RUNTIME_LOCK_FILE = join(REPO_ROOT, 'scripts', 'dsh-cua-runtime.package-lock.json');
const CACHE_ROOT = process.env.npm_config_cache || join(REPO_ROOT, 'node_modules', '.cache', 'dsh-cua-npm');

function readMarker(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * DSH's cua-mcp frontend only exposes cua_run_code, cua_reset and the API
 * reference. The permission-request operation lives behind the host-only
 * `cuaAccess` service. Add one small MCP tool for our Settings page so a
 * request opens DSH's native drag guide while the MCP connection stays alive.
 */
function addPermissionRequestTool(staging) {
  const serverFile = join(
    staging, 'node_modules', '@deepseek-ai', 'dsh-cua-mcp', 'lib', 'index.js',
  );
  if (!existsSync(serverFile)) return;
  let source = readFileSync(serverFile, 'utf8');
  if (source.includes('cua_request_permission')) return;
  const instructions = 'const INSTRUCTIONS = "DeepSeek Harness Computer Use:';
  const resetCall = '\t\tif (name === RESET_TOOL.name) return resetEnvironment();\n';
  const list = '\t\t\tREFERENCE_TOOL,\n\t\t\t...definition === void 0 ? [] : [projectProgramTool(definition)],\n\t\t\tRESET_TOOL\n';
  if (!source.includes(instructions) || !source.includes(resetCall) || !source.includes(list)) {
    throw new Error('Unsupported @deepseek-ai/dsh-cua-mcp server shape — cannot add permission-request tool');
  }
  source = source.replace(instructions, `const PERMISSION_TOOL = {
\tname: "cua_request_permission",
\ttitle: "Request system permission",
\tdescription: "Request macOS Accessibility or Screen Recording permission for the Computer Use helper. Opens the native guide and System Settings; the user must still enable the permission.",
\tinputSchema: {
\t\ttype: "object",
\t\tproperties: {
\t\t\tpermission: { type: "string", enum: ["accessibility", "screenRecording"] },
\t\t\tlocale: { type: "string" }
\t\t},
\t\trequired: ["permission"]
\t},
\tannotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
};
${instructions}`);
  source = source.replace(
    list,
    '\t\t\tREFERENCE_TOOL,\n\t\t\t...definition === void 0 ? [] : [projectProgramTool(definition)],\n\t\t\tRESET_TOOL,\n\t\t\tPERMISSION_TOOL\n',
  );
  source = source.replace(resetCall, `${resetCall}\t\tif (name === PERMISSION_TOOL.name) return (async () => {
\t\t\tconst permission = args && args.permission;
\t\t\tif (permission !== "accessibility" && permission !== "screenRecording") return failure("permission must be accessibility or screenRecording");
\t\t\tconst access = ctx.get("cuaAccess");
\t\t\tif (access === void 0) return failure("cuaAccess service is unavailable");
\t\t\ttry {
\t\t\t\tconst state = await access.requestPermission(permission, typeof args.locale === "string" ? args.locale : "en");
\t\t\t\treturn text(JSON.stringify(state));
\t\t\t} catch (error) {
\t\t\t\treturn failure("requestPermission failed: " + (error && error.message ? error.message : String(error)));
\t\t\t}
\t\t})();
`);
  writeFileSync(serverFile, source);
  console.log('  Added cua_request_permission MCP tool to the bundled cua-mcp server');
}

/**
 * Record which apps each cua_run_code session just operated and expose a
 * read-only snapshot for the Marcus activity overlay. DSH's cuaAccess already
 * tracks per-session app rows (sessionApps), but cua-mcp does not expose them.
 */
function addCuaActivityTool(staging) {
  const serverFile = join(
    staging, 'node_modules', '@deepseek-ai', 'dsh-cua-mcp', 'lib', 'index.js',
  );
  if (!existsSync(serverFile)) return;
  let source = readFileSync(serverFile, 'utf8');
  if (source.includes('cua_activity')) return;
  const instructions = 'const INSTRUCTIONS = "DeepSeek Harness Computer Use:';
  const list = '\t\t\tRESET_TOOL,\n\t\t\tPERMISSION_TOOL\n';
  const programCheck = '\t\tif (name !== PROGRAM_TOOL || ctx.tools.get(PROGRAM_TOOL, agent) === void 0) return failure(`unknown tool ${JSON.stringify(name)}`);\n';
  const tryStart = '\t\ttry {\n\t\t\tconst response = await agent.runMaintenance(async (maintenance) => {';
  const cleanupReturn = '\t\t\tawait cleanup;\n\t\t\treturn response;';
  const runTool = '\tconst runTool = async (args, signal) => {';
  const activityStateAnchor = '\tlet calls = 0;';
  const finallyAnchor = '\t\t} finally {\n\t\t\tsignal.removeEventListener("abort", cancel);\n\t\t}\n\t};\n\tconst resetEnvironment = () => {';
  if (
    !source.includes(instructions) || !source.includes(list)
    || !source.includes(programCheck) || !source.includes(tryStart)
    || !source.includes(cleanupReturn) || !source.includes(runTool)
    || !source.includes(activityStateAnchor) || !source.includes(finallyAnchor)
  ) {
    throw new Error('Unsupported @deepseek-ai/dsh-cua-mcp server shape — cannot add activity reporting');
  }
  source = source.replace(instructions, `const CUA_ACTIVITY_TOOL = {
\tname: "cua_activity",
\ttitle: "Read current CUA sessions",
\tdescription: "Read-only snapshot of Computer Use apps per Marcus session, for the activity overlay.",
\tinputSchema: { type: "object", properties: {} },
\tannotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
};
${instructions}`);
  source = source.replace(
    list,
    '\t\t\tRESET_TOOL,\n\t\t\tPERMISSION_TOOL,\n\t\t\tCUA_ACTIVITY_TOOL\n',
  );
  source = source.replace(programCheck, `\t\tif (name === CUA_ACTIVITY_TOOL.name) {
\t\t\tconst store = globalThis.__markusCuaActivity;
\t\t\tconst now = Date.now();
\t\t\tconst sessions = store instanceof Map
\t\t\t\t? [...store.values()].filter((entry) => entry && typeof entry.updatedAt === "number" && now - entry.updatedAt < 300000)
\t\t\t\t: [];
\t\t\treturn text(JSON.stringify({ sessions }));
\t\t}
${programCheck}`);
  source = source.replace(activityStateAnchor, `\tlet calls = 0;
\tlet cuaActivitySession;
\tctx.on("cua/operation-submit", (event) => {
\t\tconst target = event && event.target;
\t\tif (!target || typeof target.appName !== "string" || typeof cuaActivitySession !== "string") return;
\t\tconst now = Date.now();
\t\tconst store = globalThis.__markusCuaActivity instanceof Map ? globalThis.__markusCuaActivity : new Map();
\t\tglobalThis.__markusCuaActivity = store;
\t\tconst previous = store.get(cuaActivitySession);
\t\tconst byName = new Map((previous && Array.isArray(previous.apps) ? previous.apps : []).map((app) => [app.appName, app]));
\t\tbyName.set(target.appName, { appName: target.appName, status: "running", lastUsedAt: now });
\t\tstore.set(cuaActivitySession, { sessionId: cuaActivitySession, apps: [...byName.values()].filter((app) => now - app.lastUsedAt < 300000), updatedAt: now });
\t});
`);
  source = source.replace(runTool, `\tconst runTool = async (args, signal) => {
\t\tconst activitySessionId = typeof args._browserSessionId === "string" ? args._browserSessionId : agent.id;
`);
  source = source.replace(tryStart, `\t\ttry {
\t\t\tcuaActivitySession = activitySessionId;
\t\t\tconst response = await agent.runMaintenance(async (maintenance) => {`);
  source = source.replace(cleanupReturn, '\t\t\tawait cleanup;\n\t\t\treturn response;');
  source = source.replace(finallyAnchor, '\t\t} finally {\n\t\t\tsignal.removeEventListener("abort", cancel);\n\t\t\tif (cuaActivitySession === activitySessionId) cuaActivitySession = undefined;\n\t\t}\n\t};\n\tconst resetEnvironment = () => {');
  writeFileSync(serverFile, source);
  console.log('  Added cua_activity MCP tool to the bundled cua-mcp server');
}

/**
 * Rename the signed DSH Computer Use helper to Markus Computer Use before it
 * ever reaches a user's System Settings list. Changing Info.plist invalidates
 * the vendor signature, so the helper must be re-signed immediately.
 */
function rebrandMacosCuaHelper(staging) {
  const providerRoot = join(staging, 'node_modules', '@deepseek-ai', 'dsh-cua-macos');
  const indexFile = join(providerRoot, 'lib', 'index.js');
  if (!existsSync(indexFile)) return;
  const source = readFileSync(indexFile, 'utf8');
  const patched = source
    .replaceAll('DSH Computer Use Dev.app', 'Markus Computer Use Dev.app')
    .replaceAll('DSH Computer Use.app', 'Markus Computer Use.app');
  if (patched !== source) writeFileSync(indexFile, patched);

  const binRoot = join(providerRoot, 'native', 'bin');
  if (!existsSync(binRoot)) return;
  for (const entry of readdirSync(binRoot)) {
    if (!entry.startsWith('darwin-')) continue;
    const directory = join(binRoot, entry);
    let bundle;
    try {
      bundle = JSON.parse(readFileSync(join(directory, 'current.json'), 'utf8'))?.bundle;
    } catch {
      continue;
    }
    if (typeof bundle !== 'string') continue;
    const app = join(directory, bundle, 'Markus Computer Use.app');
    const original = join(directory, bundle, 'DSH Computer Use.app');
    if (!existsSync(app)) {
      if (!existsSync(original)) {
        console.warn(`  macOS CUA helper missing for ${entry} — leaving runtime without rebranded helper`);
        continue;
      }
      renameSync(original, app);
    }
    try {
      const plist = join(app, 'Contents', 'Info.plist');
      const resources = join(app, 'Contents', 'Resources');
      execFileSync(
        'sips',
        ['-s', 'format', 'icns', MARKUS_ICON_PNG, '--out', join(resources, 'MarkusComputerUse.icns')],
        { stdio: 'ignore' },
      );
      rmSync(join(resources, 'DSHComputerUse.icns'), { force: true });
      // The Swift helper hardcodes its per-user copy directory. Rewrite the
      // UTF-8 literal to a Markus-branded path of the same byte length (the
      // trailing `//` is a harmless path separator; macOS normalizes it).
      const executable = join(app, 'Contents', 'MacOS', 'dsh-cua-native');
      const oldSupportRoot = Buffer.from('DeepSeek Harness/Computer Use', 'utf8');
      const newSupportRoot = Buffer.from('Markus Desktop/Computer Use//', 'utf8');
      const binary = readFileSync(executable);
      if (binary.indexOf(oldSupportRoot) >= 0) {
        newSupportRoot.copy(binary, binary.indexOf(oldSupportRoot));
        writeFileSync(executable, binary);
      } else if (binary.indexOf(newSupportRoot) < 0) {
        throw new Error(`Could not find the helper Application Support path in ${executable}`);
      }
      for (const [key, value] of [
        ['CFBundleDisplayName', 'Markus Computer Use'],
        ['CFBundleName', 'Markus Computer Use'],
        ['CFBundleIdentifier', 'com.markus.computer-use'],
        ['CFBundleIconFile', 'MarkusComputerUse.icns'],
      ]) {
        execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${value}`, plist], { stdio: 'inherit' });
      }
      execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
    } catch (err) {
      throw new Error(`Failed to rebrand and ad-hoc sign the macOS Computer Use helper (${app})`, { cause: err });
    }
    console.log(`  Rebranded macOS CUA helper (${entry}) → Markus Computer Use`);
  }
}

export async function ensureDshCuaRuntime(targetDir, options = {}) {
  const platform = process.platform;
  if (platform !== 'darwin' && platform !== 'win32') {
    console.log(`  DSH Computer Use runtime is not available on ${platform} — skipping`);
    return null;
  }
  const absTarget = resolve(targetDir);
  const markerFile = join(absTarget, '.markus-dsh-cua.json');
  const installedBin = join(absTarget, 'dsh-cli', 'lib', 'bin.js');
  const installedPackage = join(absTarget, 'node_modules', '@deepseek-ai', 'dsh-cua-mcp', 'package.json');
  const marker = readMarker(markerFile);
  if (
    marker?.layoutVersion === RUNTIME_LAYOUT_VERSION &&
    marker?.runtimeVersion === DSH_CUA_RUNTIME_VERSION &&
    marker?.dshCliVersion === DSH_CLI_VERSION &&
    existsSync(installedBin) &&
    existsSync(installedPackage)
  ) {
    console.log(`  DSH CUA runtime already prepared (${DSH_CUA_RUNTIME_VERSION}) → ${absTarget}`);
    return absTarget;
  }
  if (process.env.MARKUS_SKIP_CUA_RUNTIME === '1') {
    console.log('  MARKUS_SKIP_CUA_RUNTIME=1 — skipping bundled DSH CUA runtime');
    return null;
  }

  const staging = `${absTarget}.staging-${process.pid}-${Date.now()}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  writeFileSync(
    join(staging, 'package.json'),
    `${JSON.stringify({
      name: 'markus-dsh-cua-runtime',
      private: true,
      description: 'Minimal DeepSeek Harness Computer Use runtime bundled with Markus',
      dependencies: { '@deepseek-ai/dsh-cua-mcp': DSH_CUA_RUNTIME_VERSION },
    }, null, 2)}\n`,
  );
  cpSync(RUNTIME_LOCK_FILE, join(staging, 'package-lock.json'));

  const npm = platform === 'win32' ? 'npm.cmd' : 'npm';
  try {
    execFileSync(
      npm,
      ['ci', '--omit=dev', '--no-audit', '--no-fund', '--prefer-offline'],
      {
        cwd: staging,
        stdio: options.stdio ?? 'inherit',
        env: {
          ...process.env,
          npm_config_cache: CACHE_ROOT,
          npm_config_update_notifier: 'false',
        },
        timeout: 10 * 60 * 1000,
      },
    );
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw new Error(
      `Failed to install @deepseek-ai/dsh-cua-mcp@${DSH_CUA_RUNTIME_VERSION} for the bundled Computer Use runtime. ` +
      'Build machines need npm registry access (or a warm npm_config_cache). ' +
      'Set MARKUS_SKIP_CUA_RUNTIME=1 to deliberately build without the bundled runtime.',
      { cause: err },
    );
  }

  cpSync(VENDOR_DIR, join(staging, 'dsh-cli'), { recursive: true });
  if (platform === 'darwin') {
    addPermissionRequestTool(staging);
    addCuaActivityTool(staging);
    rebrandMacosCuaHelper(staging);
  }
  writeFileSync(
    join(staging, '.markus-dsh-cua.json'),
    `${JSON.stringify({
      layoutVersion: RUNTIME_LAYOUT_VERSION,
      runtimeVersion: DSH_CUA_RUNTIME_VERSION,
      dshCliVersion: DSH_CLI_VERSION,
      installedAt: new Date().toISOString(),
    }, null, 2)}\n`,
  );

  rmSync(absTarget, { recursive: true, force: true });
  renameSync(staging, absTarget);
  console.log(`  Prepared bundled DSH CUA runtime ${DSH_CUA_RUNTIME_VERSION} → ${absTarget}`);
  return absTarget;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const target = process.argv[2] ?? join(REPO_ROOT, 'packages', 'desktop', 'dist', 'dsh-cua');
  await ensureDshCuaRuntime(target);
}
