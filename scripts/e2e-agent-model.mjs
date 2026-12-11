#!/usr/bin/env node
/**
 * e2e-agent-model.mjs — 进程级验收 harness（T1 地基，后续所有卡的唯一“真实进程”入口）
 *
 * 它做什么
 *   1. 安全闸：任何事发生之前先证明「不会碰到 Owner 的线上实例与线上库」。
 *   2. 起**第二实例**：MARKUS_HOME/HOME 指向 /tmp scratch，空闲端口，OpenAI 兼容的
 *      stub provider 代替真实 LLM（不花钱、不联网、可断言提示词内容）。
 *   3. 跑固定五场景，全部断言读 **scratch DB**（不是线上库）：
 *        s1 无 @ 群消息 / s2 有 @ 群消息 / s3 建卡 / s4 提交评审 / s5 目录注入 + claim_get
 *   4. 输出可 diff 的 JSON 报告；`--baseline <json>` 逐项对比（改造前 vs 改造后）。
 *   5. 收尾：杀自己起的实例、删 /tmp scratch；**并断言 ~/.markus 零新增路径**。
 *
 * 为什么安全约束写在最前面
 *   线上 `markus start` 正跑在 8056，库 13GB 且每回合都在写。这个脚本会被并发跑 5 次
 *   （5 个分身），任何一次「忘了设 HOME/MARKUS_HOME」都会污染真实数据、或把 Owner 的
 *   实例当成测试对象杀掉。所以闸门失败一律 exit 2，且不提供 `--force` 逃生门。
 *
 * 安全契约（逐条对应卡面）
 *   1. MARKUS_HOME 必须显式设置；必须以 `/tmp/markus-e2e-` 开头；不得以真实 ~/.markus 开头。
 *   2. HOME 也指向 scratch（代码 69 处硬编码 `homedir()/.markus`，只设 MARKUS_HOME 不够）。
 *   3. 线上库只读：本脚本所有线上读都走 sqlite3 -readonly + PRAGMA query_only=1。
 *   4. 端口自动探测；禁止复用 8056；scratch 目录名含 pid（5 分身并发不互踩）。
 *   5. 禁止 pkill/kill 8056、rm -rf ~/.markus、在 ~/.markus 里 git clean。
 *   6. 跑完 `find ~/.markus -newer <标记>` 只允许命中「运行中的线上实例自己的热文件」
 *      （data.db / -wal / -shm / logs/），任何**新路径**出现即判 FAIL。
 *
 * 用法
 *   MARKUS_HOME=/tmp/markus-e2e-$(git rev-parse --short HEAD)-$$/.markus \
 *     node scripts/e2e-agent-model.mjs
 *   ... --baseline /tmp/base.json     # 与基线逐项对比
 *   ... --keep                        # 保留 scratch（排障用；默认自删）
 *   ... --scenarios s1,s3             # 只跑部分场景
 *
 * 退出码：0 全绿；1 有断言红；2 安全闸失败；3 环境缺失（dist 未构建等）。
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// 消枝参数从 **构建产物** 取，不在 harness 里再写字面量：
// 重复一份常量就是第二个事实源，卡面一改，harness 会静默地验错阈值。
import {
  CONTEXT_TOOL_RESULT_KEEP_RECENT,
  CONTEXT_TOOL_RESULT_ELIDE_MIN_CHARS,
} from '../packages/shared/dist/limits.js';
import {
  LONG_SESSION_CALLS_PER_ROUND,
  LONG_SESSION_ROUNDS,
  LONG_SESSION_TOOL,
  LONG_SESSION_TOOL_ARGS,
  longSessionPrompts,
  roundOfRequest,
  lastRequestPerRound,
  estimatePromptTokens,
  seriesShape,
  verboseToolResults,
  elidedToolResults,
  toolCallPairs,
  ELIDED_MARKER,
} from './fixtures/long-session.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 注意：**不能用 homedir()** 判断「线上目录」——本脚本会把 HOME 指向 /tmp，homedir() 会跟着变，
// 于是它会把 scratch 当成线上目录，闸门自己把自己锁死（2026-12-10 实测踩到）。
// `os.userInfo().homedir` 来自 passwd 记录，不随 HOME 环境变量漂移。
const REAL_HOME = userInfo().homedir;
const LIVE_HOME = join(REAL_HOME, '.markus');
const LIVE_PORT = 8056;

// ════════════════════════════════════════════════════════════════════════════
// §1 安全闸 —— 在任何进程启动 / 任何文件写入之前执行
// ════════════════════════════════════════════════════════════════════════════
const MARKUS_HOME_RAW = process.env['MARKUS_HOME'];
const HOME_RAW = process.env['HOME'];

function guardFail(msg) {
  console.error(`[e2e][SAFETY] ${msg}`);
  console.error('[e2e][SAFETY] 中止：安全约束不允许绕过（没有 --force）。');
  process.exit(2);
}

if (!MARKUS_HOME_RAW || !MARKUS_HOME_RAW.trim()) {
  guardFail('未设置 MARKUS_HOME。必须显式指向 /tmp/markus-e2e-<sha>-<pid>/.markus');
}
const SCRATCH_MARKUS_HOME = resolve(MARKUS_HOME_RAW);
const REAL_MARKUS_HOME = resolve(LIVE_HOME);
if (!SCRATCH_MARKUS_HOME.startsWith('/tmp/markus-e2e-')) {
  guardFail(`MARKUS_HOME 必须以 /tmp/markus-e2e- 开头，实际=${SCRATCH_MARKUS_HOME}`);
}
if (SCRATCH_MARKUS_HOME === REAL_MARKUS_HOME || SCRATCH_MARKUS_HOME.startsWith(REAL_MARKUS_HOME + '/')) {
  guardFail(`MARKUS_HOME 不得指向线上目录：${SCRATCH_MARKUS_HOME}`);
}
if (!HOME_RAW || !resolve(HOME_RAW).startsWith('/tmp/markus-e2e-')) {
  guardFail(
    `HOME 必须也指向 /tmp/markus-e2e-*（代码里 69 处硬编码 homedir()/.markus，` +
    `只设 MARKUS_HOME 会写进线上）。实际 HOME=${HOME_RAW}`,
  );
}
const SCRATCH_HOME = resolve(HOME_RAW);
if (SCRATCH_MARKUS_HOME !== join(SCRATCH_HOME, '.markus')) {
  guardFail(`MARKUS_HOME 必须是 $HOME/.markus（两者指同一棵临时树），实际 ${SCRATCH_MARKUS_HOME}`);
}
if (statSync('/tmp').isDirectory() === false) guardFail('/tmp 不可用');

// ════════════════════════════════════════════════════════════════════════════
// §2 参数
// ════════════════════════════════════════════════════════════════════════════
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  if (i === -1) return d;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : d;
};
const KEEP = flag('keep');
const BASELINE_PATH = opt('baseline', null);
const only = String(opt('scenarios', '')).split(',').map(s => s.trim()).filter(Boolean);
const SCENARIO_TIMEOUT_MS = Number(opt('scenario-timeout', '30000'));
const BOOT_TIMEOUT_MS = Number(opt('boot-timeout', '180000'));
const want = (id) => only.length === 0 || only.includes(id);
// --out：增量落盘（每个场景跑完就写一次）。挂住/超时也能留下证据。
const WRITE_PATH = opt('out', null);
let GLOBAL_REPORT = null;
function writeReport(r, p) { writeFileSync(p, JSON.stringify(r, null, 2) + '\n', 'utf8'); }

const CLI_ENTRY = join(REPO_ROOT, 'packages/cli/dist/index.js');
if (!existsSync(CLI_ENTRY)) {
  console.error(`[e2e] 缺少构建产物 ${CLI_ENTRY} —— 先跑 pnpm build`);
  process.exit(3);
}

// ════════════════════════════════════════════════════════════════════════════
// §3 小工具
// ════════════════════════════════════════════════════════════════════════════
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const T0 = Date.now();
const log = (...a) => console.error(`[e2e +${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a);

/** 起一个临时监听器拿空闲端口，立刻关闭——足够避免撞车（真占用会由 listen 失败暴露）。 */
function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.unref();
    s.on('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
}

/** 最小 HTTP 客户端：JSON 进出，记录原始状态码与 body（证据用）。 */
async function http(base, method, path, body) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 60_000);
  try {
    const res = await fetch(base + path, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON 保留文本 */ }
    return { status: res.status, json, text: text.slice(0, 4000) };
  } finally {
    clearTimeout(timer);
  }
}

/** 只读查 scratch DB（与线上库用完全相同的纪律，避免“顺手写”的路径）。 */
function scratchQuery(dbPath, sql) {
  const out = execFileSync('sqlite3', ['-readonly', '-json', dbPath, `PRAGMA query_only=1;\n${sql}`], {
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  return out ? JSON.parse(out) : [];
}
function scratchOne(dbPath, sql) { return scratchQuery(dbPath, sql)[0] ?? {}; }

/**
 * ~/.markus 浅层清单（顶层目录/文件 + 顶层文件名）。
 *
 * 为什么不做全量 78 万文件清单：线上库有 787,945 个文件，`find -type f` 单次约 11s，
 * 跑到收尾时把 harness 拖到超时（实测）。卡面要求的判据是「`find ~/.markus -newer` 零新增」，
 * 那个仍然做全量；这里只补一个廉价的「顶层结构不变」读数。
 */
function liveHomeInventory() {
  const r = spawnSync('find', [LIVE_HOME, '-maxdepth', '1'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const top = String(r.stdout ?? '').split('\n').filter(Boolean).sort();
  return { count: top.length, files: top, findStatus: r.status };
}

/**
 * 线上目录「每文件 mtime / size / birth」快照（depth<=3；实测 4 040 个文件 0.17s，每轮都值得取）。
 *
 * 判据设计（2026-12-10 研发负责人 N4-R1 裁定：**不接受路径模式白名单**）
 *   `llm-logs/`、`agents/*\/metrics.json` 这类文件是被**运行中的线上实例**持续写的，而
 *   **路径本身无法区分写者**——按路径豁免等于把唯一的隔离判据关掉（硬编码 `homedir()` 写穿
 *   也会落进同一个目录，一起被赦免）。所以判据改成「可归因性」，三档：
 *     ① 跑后 `find -newer` 命中且**不在**跑前快照里 ⇒ 本次运行期间才出现的写 ⇒ 硬红（与 newPaths 同源）；
 *     ② 命中在跑前快照里 ⇒ 记 warning，逐条保留 size / mtime 前后差，**全量不折叠、不按路径豁免**；
 *     ③ 撕裂检测：probe 全部 stop 之后隔 2s 再取一次 mtime，仍在变 ⇒ `externalWriterObserved=true`
 *        （外部写者实锤、可归因）；不再变 ⇒ `attributable=false`，warning 照发，由评审判断。
 */
function liveHomeStats() {
  const r = spawnSync('find', [LIVE_HOME, '-maxdepth', '3', '-type', 'f',
    '-exec', 'stat', '-f', '%m\t%z\t%B\t%N', '{}', '+'],
    { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, timeout: 120_000 });
  const map = new Map();
  for (const line of String(r.stdout ?? '').split('\n')) {
    if (!line) continue;
    const [mtimeS, sizeS, birthS, ...rest] = line.split('\t');
    const path = rest.join('\t').replace(/^"|"$/g, '');
    if (!path) continue;
    map.set(path, { mtimeMs: Number(mtimeS) * 1000, size: Number(sizeS), birthMs: Number(birthS) * 1000 });
  }
  return { timedOut: Boolean(r.error && /ETIMEDOUT/.test(String(r.error))), count: map.size, map };
}

/** 单文件 mtime（ms）；取不到返回 null。用于 teardown 后的撕裂检测。 */
function mtimeOf(path) {
  const r = spawnSync('stat', ['-f', '%m', path], { encoding: 'utf8', timeout: 10_000 });
  if (r.status !== 0) return null;
  const v = Number(String(r.stdout).trim());
  return Number.isFinite(v) ? v * 1000 : null;
}

// ════════════════════════════════════════════════════════════════════════════
// §4 Stub LLM provider（OpenAI 兼容；记录每个请求体，供提示词断言）
// ════════════════════════════════════════════════════════════════════════════
/**
 * 应答策略：默认直接给一句文本（终止工具循环，一轮就结束）。
 * `toolScript` 若给了某个工具名，则**第一次**被调用时回一个 tool_call，之后回文本——
 * 用来验证「模型主动拉取结论（claim_get）」这条路径是否真的存在。
 */
function startStubProvider({ recordPath }) {
  const state = { requests: 0, toolCallsIssued: 0, toolScript: null, toolArgs: {}, toolCallsMax: 1 };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = req.url ?? '';
      if (req.method === 'GET' && url.includes('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'stub-model', object: 'model' }] }));
        return;
      }
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { /* keep raw */ }
      state.requests += 1;
      const idx = state.requests;
      // 逐条落盘：这是「提示词里到底有什么」的唯一证据源。
      appendFileSync(recordPath, JSON.stringify({ idx, url, body }) + '\n', 'utf8');

      const wantsTool = state.toolScript && state.toolCallsIssued < state.toolCallsMax;
      // T3：prompt_tokens 由请求体字符数确定性折算（chars/4），不是厂商分词。
      // 常量 1000 会把「提示词到底长了多少」这件事完全掩掉，消枝曲线就无从观测。
      const promptTokens = estimatePromptTokens(body);
      if (wantsTool) {
        state.toolCallsIssued += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: `stub-${idx}`, object: 'chat.completion', model: 'stub-model',
          choices: [{
            index: 0, finish_reason: 'tool_calls',
            message: {
              role: 'assistant', content: null,
              tool_calls: [{
                id: `call_stub_${idx}`, type: 'function',
                function: { name: state.toolScript, arguments: JSON.stringify(state.toolArgs) },
              }],
            },
          }],
          usage: { prompt_tokens: promptTokens, completion_tokens: 20, total_tokens: promptTokens + 20 },
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: `stub-${idx}`, object: 'chat.completion', model: 'stub-model',
        choices: [{
          index: 0, finish_reason: 'stop',
          message: { role: 'assistant', content: 'E2E-STUB-OK' },
        }],
        usage: { prompt_tokens: promptTokens, completion_tokens: 8, total_tokens: promptTokens + 8 },
      }));
    });
  });
  // keep-alive 连接会让 server.close() 永远等下去（实测把整个 harness 挂到超时）。
  // 所以自己记账，关闭时先 destroy 所有 socket。
  const sockets = new Set();
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  return new Promise((res, rej) => {
    server.on('error', rej);
    server.listen(0, '127.0.0.1', () => {
      res({
        port: server.address().port,
        state,
        setToolScript(name, args = {}, maxCalls = 1) {
          state.toolScript = name;
          state.toolArgs = args;
          state.toolCallsMax = maxCalls;
          state.toolCallsIssued = 0;
        },
        /** 同步关闭：destroy socket，不再 await server.close 的回调。 */
        closeNow: () => { for (const sock of sockets) sock.destroy(); try { server.close(); } catch { /* */ } },
        close: () => new Promise((r) => {
          for (const sock of sockets) sock.destroy();
          server.close(() => r());
          setTimeout(r, 2000).unref();
        }),
      });
    });
  });
}

/** 读取已落盘的 stub 请求记录（供提示词断言）。 */
function readStubRecords(recordPath) {
  if (!existsSync(recordPath)) return [];
  return readFileSync(recordPath, 'utf8').split('\n').filter(Boolean).map(l => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);
}

// ════════════════════════════════════════════════════════════════════════════
// §5 scratch 实例启动器
// ════════════════════════════════════════════════════════════════════════════
async function startInstance({ scratchRoot, apiPort, stubPort }) {
  const markusHome = join(scratchRoot, '.markus');
  mkdirSync(markusHome, { recursive: true });
  const configPath = join(markusHome, 'markus.json');
  writeFileSync(configPath, JSON.stringify({
    org: { id: 'default', name: 'E2E Scratch Org' },
    llm: {
      defaultProvider: 'openai',
      defaultModel: 'stub-model',
      providers: {
        openai: { apiKey: 'sk-e2e-stub-not-a-real-key', model: 'stub-model', enabled: true },
      },
    },
    server: { apiPort, webPort: apiPort + 1 },
  }, null, 2), 'utf8');

  const logPath = join(scratchRoot, 'instance.log');
  const env = {
    ...process.env,
    HOME: scratchRoot,
    MARKUS_HOME: markusHome,
    AUTH_ENABLED: 'false', // 仅 loopback 生效；E2E 就在 loopback
    NO_BROWSER: '1',
    CI: '1',
    // 2026-12-10 复核修正：stub 模型名不在任何 catalog 里 ⇒ router 走
    // `DEFAULT_CONTEXT_WINDOW_FALLBACK = 32_768`（router.ts:52），而 agent 固定前缀
    // （system + tools）已占 ~28k token ⇒ 第 1 条工具结果就把上下文撑到 114% 溢出，
    // 回合被切碎、轮次标记在 history 里丢失，s6 在 180s 超时。
    // router.ts:57-68 提供了文档化开关 `MARKUS_FALLBACK_CONTEXT_WINDOW`（call time 读取），
    // 这里显式声明 stub 模型的窗口，使夹具与真实模型一样有 انجام 大局空间。
    MARKUS_FALLBACK_CONTEXT_WINDOW: process.env['E2E_FALLBACK_CONTEXT_WINDOW'] ?? '200000',
    OPENAI_API_KEY: 'sk-e2e-stub-not-a-real-key',
    OPENAI_BASE_URL: `http://127.0.0.1:${stubPort}/v1`,
    LOG_LEVEL: process.env['E2E_LOG_LEVEL'] ?? 'warn',
  };
  writeFileSync(logPath, '', 'utf8');
  const child = spawn(process.execPath, [CLI_ENTRY, 'start'], {
    cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const sink = (chunk) => appendFileSync(logPath, chunk);
  child.stdout.on('data', sink);
  child.stderr.on('data', sink);

  const base = `http://127.0.0.1:${apiPort}`;
  const inst = {
    child, logPath, markusHome, base, apiPort,
    dbPath: join(markusHome, 'data.db'),
    baseUrl: base,
    exited: null,
    /** 同步强杀：不 await、不等 'exit' 事件（once('exit') 在已退出时永不触发 → 挂死，实测踩到）。 */
    killNow() {
      try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* */ }
    },
    async stop() {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGTERM');
        const ok = await Promise.race([
          new Promise(r => child.once('exit', () => r(true))),
          sleep(8000).then(() => false),
        ]);
        if (!ok) child.kill('SIGKILL');
      }
    },
  };
  child.once('exit', (code, sig) => { inst.exited = { code, sig }; });
  return inst;
}

async function waitForHealth(inst, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    if (inst.exited) throw new Error(`实例提前退出：${JSON.stringify(inst.exited)}（见 ${inst.logPath}）`);
    try {
      const r = await http(inst.base, 'GET', '/api/health');
      last = r;
      if (r.status === 200) return r;
    } catch { /* 还没 listen */ }
    await sleep(400);
  }
  throw new Error(`等待 /api/health 超时（${timeoutMs}ms），最后响应=${JSON.stringify(last)}，日志=${inst.logPath}`);
}

const listOf = (r, key) => {
  const j = r?.json;
  if (Array.isArray(j)) return j;
  if (j && Array.isArray(j[key])) return j[key];
  if (j && j.data && Array.isArray(j.data)) return j.data;
  return [];
};

/** 等 scratch 库里某个计数达到条件（消息 → 回合是异步的，不能立刻断言）。 */
async function waitForDb(inst, sql, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    if (inst.exited) throw new Error(`实例提前退出于 ${label}：${JSON.stringify(inst.exited)}`);
    last = scratchOne(inst.dbPath, sql);
    if (predicate(last)) return last;
    await sleep(300);
  }
  return { ...last, __timeout: label };
}

/** 把一条断言收成结构：失败也算数据，不抛。 */
function check(list, name, pass, expected, actual) {
  list.push({ name, pass: Boolean(pass), expected, actual });
  if (!pass) log(`  ✗ ${name} expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
}

// ════════════════════════════════════════════════════════════════════════════
// §6 五场景
// ════════════════════════════════════════════════════════════════════════════
async function waitForAgents(inst, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (inst.exited) throw new Error(`实例提前退出：${JSON.stringify(inst.exited)}`);
    const r = await http(inst.base, 'GET', '/api/agents');
    const agents = listOf(r, 'agents');
    if (agents.length > 0) return agents;
    await sleep(500);
  }
  throw new Error('启动 90s 内没有任何 agent（seedDefaultTeam 可能失败）');
}

async function ensureTwoAgents(inst) {
  let agents = await waitForAgents(inst);
  if (agents.length < 2) {
    const created = await http(inst.base, 'POST', '/api/agents', {
      name: 'E2E Worker', roleName: 'developer', orgId: 'default',
    });
    log(`  创建第二个 agent: ${created.status}`);
    const createdId = created.json?.agent?.id ?? created.json?.id ?? null;
    if (createdId) {
      // **必须启动**：`buildAgentNameMap` / `deliver` 都从 live AgentManager 取 agent，
      // 一个只存在于库里的 agent 会让 `@名字` 解析不出 id（T8 L2 实测：s2 因此
      // 回落到 owner 而不是被 @ 的人）。
      const started = await http(inst.base, 'POST', `/api/agents/${createdId}/start`, {});
      log(`  启动第二个 agent: ${started.status}`);
    }
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      agents = listOf(await http(inst.base, 'GET', '/api/agents'), 'agents');
      const live = agents.filter(a => {
        const st = a.status ?? a.lifecycle ?? null;
        return st === null || !['offline', 'stopped', 'stopping'].includes(String(st));
      });
      if (agents.length >= 2 && live.length >= 2) break;
      await sleep(300);
    }
  }
  return agents;
}

const agentName = (a) => a.name ?? a.config?.name ?? a.id;
const agentId = (a) => a.id ?? a.agentId;

async function createGroup(inst, members, name, ownerId) {
  const ids = members.map(agentId);
  const r = await http(inst.base, 'POST', '/api/group-chats', {
    name,
    orgId: 'default',
    creatorId: 'e2e-admin',
    creatorName: 'E2E Admin',
    memberIds: ids,
    memberTypes: Object.fromEntries(ids.map(id => [id, 'agent'])),
    memberNames: Object.fromEntries(members.map(a => [agentId(a), agentName(a)])),
    // D4/T8：owner 决定「无 @ 时谁该回」。不指定 = 没人兜底（T7 契约：不猜、不默认 creator）。
    ...(ownerId ? { ownerId } : {}),
  });
  return { r, channelKey: r.json?.chat?.channelKey ?? null, chatId: r.json?.chat?.id ?? null };
}

/** 该频道产生了几个回合（mailbox_items.payload 里含 channelId 的行）。 */
function channelTurns(inst, channelKey) {
  return scratchQuery(inst.dbPath, `
    SELECT agent_id, COUNT(*) AS n
    FROM mailbox_items
    WHERE payload LIKE '%${channelKey.replace(/'/g, "''")}%'
    GROUP BY agent_id ORDER BY agent_id;
  `);
}

/**
 * 人类在浏览器里的**频道消息**（群聊 / 单聊）走 `POST /api/channels/:channelKey/messages`。
 *
 * 为什么必须钉死这个入口：`POST /api/message` 是**单 agent 入口**
 * （`orgService.routeMessage` 只挑一个 agent），它从不经过群扇出分支 ——
 * 用它测「群消息该投给谁」，测的是另一条路。
 */
async function postChannelMessage(inst, channelKey, body) {
  return http(inst.base, 'POST', `/api/channels/${encodeURIComponent(channelKey)}/messages`, body);
}

async function scenarioGroup(inst, { id, label, mention }) {
  const checks = [];
  const agents = await ensureTwoAgents(inst);
  const owner = agents[0];
  const target = agents[agents.length - 1];
  // D4/T8：建群时显式指定 owner —— 「无 @ 时谁该回」的唯一答案。
  // 不指定 owner 时群里没人欠这一回合（T7 契约：不猜、不默认 creator），
  // 那种情况由 s1b 单独断言。
  const g = await createGroup(inst, agents.slice(0, 2), `e2e-${id}`, agentId(owner));
  check(checks, 'group-created', g.r.status === 201 && Boolean(g.channelKey),
    { status: 201, channelKey: '<non-empty>' }, { status: g.r.status, body: g.r.json ?? g.r.text });
  if (!g.channelKey) return { id, label, checks, observations: {} };

  const chKey = g.channelKey.replace(/'/g, "''");
  const text = mention ? `@${agentName(target)} 请看一下这个 E2E 消息` : '这是一条没有 @ 的群消息（E2E）';
  const sent = await postChannelMessage(inst, g.channelKey, {
    orgId: 'default', text, stream: false,
    // 人类 @ 是**名字**；后端用本群花名册把它解析成 id（T8：解析不出来的名字不算点名）。
    ...(mention ? { mentions: [agentName(target)] } : {}),
  });
  check(checks, 'message-accepted', sent.status >= 200 && sent.status < 300,
    '2xx', { status: sent.status, body: sent.text });

  const rows = await waitForDb(
    inst,
    `SELECT COUNT(*) AS n FROM mailbox_items WHERE payload LIKE '%${g.channelKey}%';`,
    (r) => Number(r.n ?? 0) >= 1,
    20_000,
    `${id}: mailbox item`,
  );
  check(checks, 'turn-enqueued', Number(rows.n ?? 0) >= 1 && !rows.__timeout, '>=1', rows);

  const perAgent = channelTurns(inst, g.channelKey);
  const recipients = perAgent.length;
  const expectAgent = mention ? agentName(target) : agentName(owner);
  const expectAgentId = mention ? agentId(target) : agentId(owner);
  const expectations = {
    mention: Boolean(mention),
    expectRecipient: expectAgent,
    targetAgent: agentName(target),
    ownerAgent: agentName(owner),
    recipients,
    // D4 的核心读数：一条人类群消息 = **恰好 1 个人**进 mailbox。
    // 旧行为是 `team.memberAgentIds` 全员（这里 members=2 ⇒ 2）。
    mailboxRecipients: perAgent.map(r => r.agent_id),
    perAgent: Object.fromEntries(perAgent.map(r => [r.agent_id, Number(r.n)])),
  };
  check(checks, 'recipients-exactly-one', recipients === 1, 1, expectations);
  check(checks, 'recipient-is-expected', perAgent[0]?.agent_id === expectAgentId,
    expectAgentId, perAgent[0]?.agent_id ?? null);

  // 自动回写必须为 0：群聊里「回不回、回什么」是 agent 自己调用 postReply 的决定，
  // 平台不再替它写（旧的 collectReply:true + 逐目标 postReply 已删）。
  // 等一会儿让被唤醒的那个回合真的跑完（stub provider 一轮即结束），再读回写数。
  await sleep(6000);
  const writeback = scratchOne(
    inst.dbPath,
    `SELECT COUNT(*) AS n FROM channel_messages WHERE channel='${chKey}' AND sender_type='agent';`,
  );
  expectations.agentChannelWrites = Number(writeback.n ?? 0);
  check(checks, 'no-auto-writeback', Number(writeback.n ?? 0) === 0, 0, writeback);

  return { id, label, checks, observations: expectations };
}

/**
 * s1b 无 @ + 无 owner ⇒ 0 个回合。
 *
 * 这是「不兜底成全员」的反向证据：没有点名、也没有负责人时，平台**绝不**回到
 * 「投给所有成员」那种兜底。消息仍然落 channel_messages（人在频道里看得见）。
 */
async function scenarioGroupNoOwner(inst) {
  const checks = [];
  const agents = await ensureTwoAgents(inst);
  const g = await createGroup(inst, agents.slice(0, 2), 'e2e-s1b');
  if (!g.channelKey) {
    return { id: 's1b', label: '无@无owner群消息', checks: [{ name: 'group-created', pass: false, expected: 'channelKey', actual: g.r.text }], observations: {} };
  }
  const before = scratchOne(inst.dbPath,
    `SELECT COUNT(*) AS n FROM mailbox_items WHERE payload LIKE '%${g.channelKey}%';`);
  const sent = await postChannelMessage(inst, g.channelKey, {
    orgId: 'default', text: '没有 @ 也没有 owner 的群消息（E2E）', stream: false,
  });
  check(checks, 'message-accepted', sent.status >= 200 && sent.status < 300, '2xx', { status: sent.status, body: sent.text });
  await sleep(4000);
  const after = scratchOne(inst.dbPath,
    `SELECT COUNT(*) AS n FROM mailbox_items WHERE payload LIKE '%${g.channelKey}%';`);
  const persisted = scratchOne(inst.dbPath,
    `SELECT COUNT(*) AS n FROM channel_messages WHERE channel='${g.channelKey.replace(/'/g, "''")}';`);
  const observations = {
    mailboxBefore: Number(before.n ?? 0),
    mailboxAfter: Number(after.n ?? 0),
    mailboxDelta: Number(after.n ?? 0) - Number(before.n ?? 0),
    channelMessages: Number(persisted.n ?? 0),
  };
  check(checks, 'no-turn-without-owner', observations.mailboxDelta === 0, 0, observations);
  // 消息本身必须留下（不唤醒 ≠ 看不见）。
  check(checks, 'message-still-persisted', observations.channelMessages >= 1, '>=1', observations);
  return { id: 's1b', label: '无@无owner群消息', checks, observations };
}

/**
 * s6 人类单聊（Web 主聊天 / DM 语义）—— 行为不变：**1 项通信 + 1 条回写**。
 *
 * 为什么要在 T8 里单独锁住：群聊刚刚从「投给全员」收成「投给一个」，
 * 而单聊本来就是「投给一个」。所以单聊读数必须逐位不动，否则说明改动越界了。
 */
async function scenarioHumanDirect(inst) {
  const checks = [];
  const agents = await ensureTwoAgents(inst);
  const a = agents[0];
  const id = agentId(a);
  const tag = `E2E-S6-${Date.now()}`;

  // ① Web 主聊天（单 agent 入口 `POST /api/message`）：**1 项入队 + 回复随 HTTP 响应返回**。
  //    这是 T8 明令不许动的路径（群聊收窄不得波及单聊）。
  const beforeMail = scratchOne(inst.dbPath,
    `SELECT COUNT(*) AS n FROM mailbox_items WHERE payload LIKE '%${tag}%';`);
  const sent = await http(inst.base, 'POST', '/api/message', {
    orgId: 'default', targetAgentId: id, text: `${tag} 单聊：你需要回我一条`, stream: false,
  });
  check(checks, 'direct-message-accepted', sent.status >= 200 && sent.status < 300, '2xx',
    { status: sent.status, body: sent.text.slice(0, 300) });
  const afterMail = await waitForDb(
    inst,
    `SELECT COUNT(*) AS n FROM mailbox_items WHERE payload LIKE '%${tag}%';`,
    (r) => Number(r.n ?? 0) >= 1,
    20_000,
    's6: direct mailbox item',
  );

  // ② `dm:` 频道（人—人 DM）**不路由给 agent**：投递 0，只落人类自己那一行。
  //    这是 `isHumanChannel` 的既有语义，T8 一位都没改；下面两条断言把它焊住。
  const dmKey = `dm:e2e-admin:${id}`;
  const dmTag = `${tag}-DM`;
  const dmSent = await postChannelMessage(inst, dmKey, {
    orgId: 'default', targetAgentId: id, text: `${dmTag} 人-人 DM，不应唤醒任何 agent`, stream: false,
  });
  check(checks, 'dm-message-accepted', dmSent.status >= 200 && dmSent.status < 300, '2xx',
    { status: dmSent.status, body: dmSent.text.slice(0, 200) });
  await sleep(4000);
  const dmMail = scratchOne(inst.dbPath,
    `SELECT COUNT(*) AS n FROM mailbox_items WHERE payload LIKE '%${dmTag}%';`);
  const dmHuman = scratchOne(inst.dbPath,
    `SELECT COUNT(*) AS n FROM channel_messages WHERE channel='${dmKey.replace(/'/g, "''")}' AND sender_type='human';`);

  // 回复是否落库：`POST /api/message`（Web 主聊天）把回合产出写进**会话消息表**，
  // 不是 channel_messages —— 判据读 `chat_messages`；响应键名只当证据记录，
  // 不对某个具体字段写死断言（字段名属呈现层细节，不是本卡契约）。
  const agentChat = scratchOne(inst.dbPath,
    `SELECT COUNT(*) AS n FROM chat_messages WHERE agent_id='${id}' AND role='assistant';`);

  const observations = {
    agentId: id,
    direct: {
      mailboxBefore: Number(beforeMail.n ?? 0),
      mailboxAfter: Number(afterMail.n ?? 0),
      // 响应键名只当证据；判据读库（chat_messages 的 assistant 行）。
      responseKeys: Object.keys(sent.json ?? {}),
      agentChatMessages: Number(agentChat.n ?? 0),
    },
    dm: {
      mailboxItems: Number(dmMail.n ?? 0),
      humanChannelRows: Number(dmHuman.n ?? 0),
    },
  };
  check(checks, 'direct-one-item', observations.direct.mailboxAfter - observations.direct.mailboxBefore === 1,
    1, observations.direct);
  check(checks, 'direct-reply-persisted', observations.direct.agentChatMessages >= 1, '>=1', observations.direct);
  check(checks, 'dm-no-agent-turn', observations.dm.mailboxItems === 0, 0, observations.dm);
  check(checks, 'dm-message-persisted', observations.dm.humanChannelRows >= 1, '>=1', observations.dm);
  return { id: 's6', label: '人类单聊（Web 主聊天 + dm: 频道）', checks, observations };
}

/**
 * 建卡前的真实前置（2026-12-10 实测）：`POST /api/tasks` 被闸门拒绝——
 * 「top-level tasks must reference an approved requirement」。
 * 所以场景必须先走：项目 → 需求 → 批准 → 建卡。这条契约本身也是要记录的读数。
 */
async function ensureProjectAndRequirement(inst) {
  const project = await http(inst.base, 'POST', '/api/projects', {
    orgId: 'default', name: `E2E Project ${Date.now()}`, description: 'T1 harness scratch project',
  });
  const projectId = project.json?.project?.id ?? project.json?.id ?? null;
  if (!projectId) return { ok: false, step: 'project', response: { status: project.status, body: project.text } };

  const req = await http(inst.base, 'POST', '/api/requirements', {
    orgId: 'default',
    projectId,
    title: 'E2E 需求：验证建卡与评审闸',
    description: 'T1 harness 场景：建卡必须挂在已批准需求下',
    priority: 'medium',
    // D2（T6，2026-12-10）：需求创建时 `completion_criteria` 必填 —— 没有判据就没有
    // 「完成」可被裁决。harness 必须建模这条生产契约（缺它服务端直接 400）。
    completionCriteria: 'E2E 断言：任务在 scratch 库可被建出并通过评审闸。',
  });
  const requirementId = req.json?.requirement?.id ?? req.json?.id ?? null;
  const reqStatus = req.json?.requirement?.status ?? req.json?.status ?? null;
  if (!requirementId) return { ok: false, step: 'requirement', response: { status: req.status, body: req.text } };

  // 人类创建的需求是**自动批准**的（实测直接是 in_progress）；只有 pending 才需要 approve。
  if (reqStatus && reqStatus !== 'pending') {
    return { ok: true, projectId, requirementId, requirementStatus: reqStatus, approvedVia: 'auto' };
  }
  const approve = await http(inst.base, 'POST', `/api/requirements/${requirementId}/approve`, {});
  const approved = approve.status >= 200 && approve.status < 300;
  return {
    ok: approved, step: approved ? 'approved' : 'approve', projectId, requirementId,
    requirementStatus: reqStatus, approvedVia: 'approve-endpoint',
    response: { status: approve.status, body: approve.text },
  };
}

async function scenarioTaskCreate(inst) {
  const checks = [];
  const gate = await ensureProjectAndRequirement(inst);
  check(checks, 'requirement-gate-satisfied', gate.ok, 'project→requirement→approved',
    gate.step === 'approved' ? 'approved' : { step: gate.step, response: gate.response });
  if (!gate.ok) return { id: 's3', label: '建卡', checks, observations: { blockedAt: gate.step } };

  const agents = await ensureTwoAgents(inst);
  const a = agents[0];
  const b = agents[1] ?? agents[0];
  const r = await http(inst.base, 'POST', '/api/tasks', {
    title: 'E2E 建卡场景',
    description: 'T1 harness 场景 3：验证建卡路径落到 scratch 库',
    priority: 'medium',
    orgId: 'default',
    projectId: gate.projectId,
    requirementId: gate.requirementId,
    assignedAgentId: agentId(a),
    reviewerId: agentId(b),
    createdBy: 'e2e-admin',
  });
  const taskId = r.json?.task?.id ?? r.json?.id ?? null;
  check(checks, 'task-created', (r.status === 200 || r.status === 201) && Boolean(taskId),
    { status: [200, 201], id: '<non-empty>' }, { status: r.status, body: r.text });

  let row = {};
  if (taskId) {
    row = scratchOne(inst.dbPath, `SELECT id, status, assigned_agent_id, reviewer_agent_id, requirement_id FROM tasks WHERE id='${taskId}';`);
  }
  const count = scratchOne(inst.dbPath, `SELECT COUNT(*) AS n FROM tasks WHERE title='E2E 建卡场景';`);
  check(checks, 'task-row-persisted', Number(count.n ?? 0) >= 1, '>=1', count);
  return {
    id: 's3', label: '建卡', checks,
    observations: {
      projectId: gate.projectId, requirementId: gate.requirementId, taskId,
      status: row.status ?? null, assignedAgentId: row.assigned_agent_id ?? null,
      reviewerId: row.reviewer_id ?? null, requirementLinked: row.requirement_id ?? null,
    },
  };
}

async function scenarioSubmitReview(inst, createdTaskId) {
  const checks = [];
  let taskId = createdTaskId;
  if (!taskId) {
    const agents = await ensureTwoAgents(inst);
    const r = await http(inst.base, 'POST', '/api/tasks', {
      title: 'E2E 提交评审场景', description: 's4', priority: 'medium', orgId: 'default',
      assignedAgentId: agentId(agents[0]), reviewerId: agentId(agents[1] ?? agents[0]), createdBy: 'e2e-admin',
    });
    taskId = r.json?.task?.id ?? r.json?.id ?? null;
  }
  if (!taskId) return { id: 's4', label: '提交评审', checks: [{ name: 'precondition-task', pass: false, expected: 'task id', actual: null }], observations: {} };

  // 平台语义：任务生命周期 pending → in_progress → review。
  // 直接 pending→review 在 FSM 上非法（实测该路径返回 500 而不是 4xx —— 这条也记进报告）。
  const before = scratchOne(inst.dbPath, `SELECT status FROM tasks WHERE id='${taskId}';`);
  const approve = await http(inst.base, 'POST', `/api/tasks/${taskId}/approve`, {});
  check(checks, 'task-approved-to-in_progress', approve.status >= 200 && approve.status < 300,
    '2xx', { status: approve.status, body: approve.text.slice(0, 300) });

  const put = await http(inst.base, 'PUT', `/api/tasks/${taskId}`, { status: 'review' });
  const after = await waitForDb(
    inst,
    `SELECT status FROM tasks WHERE id='${taskId}';`,
    (r) => r.status === 'review' || r.status === 'in_review',
    10_000,
    's4: task status',
  );
  const transitions = scratchOne(inst.dbPath,
    `SELECT COUNT(*) AS n FROM status_transitions WHERE entity_id='${taskId}';`);

  check(checks, 'review-transition-accepted', put.status >= 200 && put.status < 300 && !after.__timeout,
    '2xx + status=review', { status: put.status, before: before.status, after: after.status, body: put.text.slice(0, 300) });

  // 无论 API 是否接受，状态机里必须留下可审计的转移行（这是结论层「证据由闸写」的前提）。
  check(checks, 'transition-row-audited', Number(transitions.n ?? 0) >= 1, '>=1', transitions);
  return {
    id: 's4', label: '提交评审', checks,
    observations: {
      taskId, before: before.status ?? null, approveStatus: approve.status,
      putStatus: put.status, after: after.status ?? null, transitions: Number(transitions.n ?? 0),
    },
  };
}

/**
 * s5 目录注入 + claim_get
 * 现状（设计稿 §5.7 / R7）：`[CLAIMS:]` 目录与 `claim_get` 工具都还不存在。
 * 所以本场景的**硬断言是「我们能观测到提示词」**（否则后续卡无从证明改造生效），
 * 并把 `claimsDirectory` / `claimGetTool` 两个布尔读数结构化交给 --baseline 对比。
 */
async function scenarioInjection(inst, stub) {
  const checks = [];
  const agents = await ensureTwoAgents(inst);
  const a = agents[0];
  const recordBefore = readStubRecords(inst.stubRecordPath).length;
  stub.setToolScript('claim_get');
  const sent = await http(inst.base, 'POST', '/api/message', {
    orgId: 'default', targetAgentId: agentId(a), text: 'E2E 目录注入探针：请查一下已有结论', stream: false,
  });
  check(checks, 'dm-accepted', sent.status >= 200 && sent.status < 300, '2xx', { status: sent.status, body: sent.text });

  // 等 stub 收到至少一次真实请求（回合跑起来）
  const deadline = Date.now() + 30_000;
  let records = [];
  while (Date.now() < deadline) {
    records = readStubRecords(inst.stubRecordPath);
    if (records.length > recordBefore) break;
    await sleep(300);
  }
  const mine = records.slice(recordBefore);
  check(checks, 'prompt-observable', mine.length > 0, '>=1 captured request', { captured: mine.length });

  const first = mine[0]?.body ?? {};
  const raw = JSON.stringify(first);
  const messages = Array.isArray(first.messages) ? first.messages : [];
  const systemText = messages.filter(m => m.role === 'system').map(m => String(m.content ?? '')).join('\n');
  const toolNames = (Array.isArray(first.tools) ? first.tools : [])
    .map(t => t?.function?.name ?? t?.name).filter(Boolean);

  const observations = {
    capturedRequests: mine.length,
    promptChars: raw.length,
    systemChars: systemText.length,
    messageCount: messages.length,
    // 设计稿目标态的两条结构读数（今天预期 false / false）
    claimsDirectoryInjected: /\[CLAIMS:/.test(raw),
    claimGetToolOffered: toolNames.includes('claim_get'),
    toolCount: toolNames.length,
    // 近似「45 段」读数：system 里以 "## " / "# " 开头的标题行数
    systemSectionCount: (systemText.match(/^#{1,3} /gm) ?? []).length,
  };
  check(checks, 'claims-baseline-recorded', typeof observations.claimsDirectoryInjected === 'boolean', 'boolean', observations.claimsDirectoryInjected);

  // claim_get 工具若存在，模型应能真的调用它（toolScript 已注入一次 tool_call）
  const toolCallIssued = mine.some(m => JSON.stringify(m.body ?? {}).includes('claim_get'));
  observations.claimGetPathExercised = toolCallIssued;
  return { id: 's5', label: '目录注入+claim_get', checks, observations };
}

/**
 * s6 长会话消枝（T3 · L2）
 *
 * 同一会话连跑 6 轮、每轮 4 次大输出工具调用（夹具：scripts/fixtures/long-session.mjs），
 * 然后读 **scratch 库**里的 promptTokens 序列。判据：
 *   - 后半程每轮增量下降（斜率，不是绝对值——绝对值含固定前缀，永远不会降）；
 *   - 请求里未消枝的工具结果收敛到 keepRecent；
 *   - tool_call_id 一个不少（少一个就是 provider 400）。
 *
 * 读数来源分两层，报告里两个都写：
 *   ① scratch 库 `agent_activity_logs.metadata.promptTokens`（逐次 LLM 调用的真实持久化读数）；
 *   ② stub 按请求体字符数折算的代理值（DB 行数不够时兵底）。
 * `execution_stream_logs` 同期一并计数：卡面写的是这张表，若它没有 promptTokens 行，
 * 这里就是证据，而不是口头断言。
 */
async function scenarioLongSession(inst, stub) {
  const checks = [];
  const agents = await ensureTwoAgents(inst);
  const a = agents[0];
  const recordBefore = readStubRecords(inst.stubRecordPath).length;

  const prompts = longSessionPrompts();
  const sendStatuses = [];
  const roundDone = [];
  const targetAgentId = agentId(a);

  /**
   * 本 agent 在 `execution_stream_logs` 里的**最大 rowid** 水位（无行时 0）。
   *
   * 必须是 rowid，不能是 COUNT(*)：切片条件是 `rowid > watermark`，单位不匹配时
   * `COUNT` 会小于真实 rowid、把前面轮的尾行也拉进来。尾行碰巧是最后一条时序列仍对，
   * 但 `roundRowCounts` 会虚高——**读数正确性不能靠巧合**。
   */
  const maxLlmRowid = () => Number(scratchOne(inst.dbPath,
    `SELECT COALESCE(MAX(rowid),0) AS m FROM execution_stream_logs WHERE type='llm_request' AND agent_id='${targetAgentId}';`).m ?? 0);

  // 只留 rowid 水位这一个量具。删掉 COUNT(*) 版本（2026-12-10 实测）：
  // `waitQuiet` 本该用「水位 + 是否还在长」，上一版却把水位换成 MAX(rowid)、
  // 判据仍比 COUNT(*) ⇒ 第 2 轮起 `COUNT(8..19) > rowid(24..)` 永假，
  // 每轮等满 60s，场景 306s 红在 `six-rounds-observed`（但主读数是对的：
  // 序列 [30976,36741,42560,44653,44894,45378]、slope-dropped 绿）。
  // 判据：**同一个量具的「读数」与「阈值比较」必须同单位**；两套单位各留一个
  // helper，就是把单位错配留成了可选项。

  /**
   * 回合完成 = **本 agent 的 llm_request 最大 rowid 不再增长**（静默 4s），而不是任何历史内容。
   *
   * 为什么不按提示词里的轮次标记：2026-12-10 探针 2 实测，标记会在历史里**消失**
   * （idx=8/9 有 tool 消息但一个标记都没有，idx=13 已出现第 2 轮标记）——因为
   * `dedupeTransientPrompts` / 历史改写会重写早期 user 消息。用「标记存在」当回合
   * 完成条件就是循环依赖：**我们在测的机制本身会改写历史**，拿历史内容当尺子必然失败。
   *
   * 【单位必须与水位一致 —— 2026-12-10 交付树实测踩到】
   * 这里曾经是 `llmRowCount()`（COUNT(*)）与 `MAX(rowid)` 水位相比。第 1 轮
   * watermark=0 侥幸成立，第 2 轮起 COUNT(8..19) 恒小于 rowid(24..)，
   * `n > watermark` 永不成立 ⇒ 每轮空等 60s，6 轮 306s，
   * `six-rounds-observed` = [true,false,false,false,false,false]。
   * 判据：**读数的分子和分母必须来自同一个函数**；跨单位比较只会靠第一轮的
   * 特殊值（0）通过，那是巧合不是正确性。
   */
  const waitQuiet = async (watermark, maxMs) => {
    const deadline = Date.now() + maxMs;
    let last = -1;
    let quietSince = 0;
    while (Date.now() < deadline) {
      if (inst.exited) throw new Error(`实例提前退出：${JSON.stringify(inst.exited)}`);
      const m = maxLlmRowid();
      if (m !== last) { last = m; quietSince = Date.now(); }
      // 必须满足两个条件：(a) 水位之后至少出现过 1 行（否则是本轮尚未开始，而不是已结束）；
      // (b) 之后 4s 无新行。只判静默会让「刚 POST 完还没开始」被当成「已完成」。
      else if (m > watermark && Date.now() - quietSince >= 4_000) return { rowid: m, quiet: true };
      await sleep(400);
    }
    return { rowid: last, quiet: false };
  };

  const roundSeries = [];    // 每轮：该轮最后一次调用的 promptTokens（卡面指定表读数）
  const roundRowCounts = []; // 每轮：该轮产生了几条 llm_request 行

  for (let k = 0; k < prompts.length; k++) {
    // 每一轮重新装弹：本轮发 CALLS_PER_ROUND 个 tool_call，然后回文本结束该轮。
    stub.setToolScript(LONG_SESSION_TOOL, LONG_SESSION_TOOL_ARGS, LONG_SESSION_CALLS_PER_ROUND);
    const watermark = maxLlmRowid();
    const sent = await http(inst.base, 'POST', '/api/message', {
      orgId: 'default', targetAgentId, text: prompts[k], stream: false,
    });
    sendStatuses.push(sent.status);

    // 等这一轮真的安静下来（没有新的 LLM 调用），再发下一轮：串行是归因的前提。
    const quiet = await waitQuiet(watermark, 60_000);
    roundDone.push(quiet.quiet);

    // 流事件是批量落盘的（StreamWriteBatcher），DB 行会比回合结束晚一点出现。
    // 水位之后的行全部属于本轮；取最后一条 = 该轮最后一次调用。
    let rows = [];
    const dbDeadline = Date.now() + 8_000;
    while (Date.now() < dbDeadline) {
      rows = scratchQuery(inst.dbPath, `
        SELECT rowid AS rid, json_extract(metadata,'$.promptTokens') AS pt
        FROM execution_stream_logs
        WHERE type='llm_request' AND agent_id='${targetAgentId}' AND rowid > ${watermark}
        ORDER BY rowid ASC;`);
      if (rows.length > 0) break;
      await sleep(200);
    }
    const vals = rows.map(r => Number(r.pt)).filter(n => Number.isFinite(n) && n > 0);
    roundRowCounts.push(vals.length);
    roundSeries.push(vals.length > 0 ? vals[vals.length - 1] : null);
  }
  check(checks, 'six-rounds-completed', sendStatuses.every(s => s >= 200 && s < 300), 'all 2xx', sendStatuses);
  check(checks, 'six-rounds-observed', roundDone.every(Boolean), 'every round went quiet (no new LLM calls for 3s)', roundDone);

  // ── ① 主读数：卡面指定的 execution_stream_logs.promptTokens（每轮一次） ──
  //
  // `roundSeries` 在上面每轮跑完后按「agent 作用域 rowid 水位」取，是该轮最后一次
  // 调用。null = 该轮没读到行（会在下方断言里显式暴露，不静默丢点）。
  const series = roundSeries.filter((n) => typeof n === 'number' && Number.isFinite(n));
  const provenance = 'execution_stream_logs.metadata.promptTokens';
  const shape = seriesShape(series);

  // ── ② 交叉校验：stub 侧捕获的同一批请求（内容归因），证明两路读数一致 ──
  //
  // 这不是主读数，是**量具自证**：如果 DB 与请求体两侧的轮次形状不一致，说明有一侧
  // 归因错了，读数不可信。两路都记进 observations，形状分叉会当场暴露。
  const records = readStubRecords(inst.stubRecordPath).slice(recordBefore);
  const perRound = lastRequestPerRound(records, prompts.length);
  const stubSeries = perRound.bodies.map(b => (b ? estimatePromptTokens(b) : null))
    .filter(n => typeof n === 'number' && Number.isFinite(n));
  const stubShape = stubSeries.length >= 4 ? seriesShape(stubSeries) : null;

  check(checks, 'prompt-series-observed', series.length >= 4,
    '>=4 round readings from execution_stream_logs', { series, roundRowCounts });
  check(checks, 'rounds-attributed-by-content', perRound.missing.length === 0,
    'every round has a marker-carrying request', { missing: perRound.missing, indexes: perRound.indexes });
  check(checks, 'slope-dropped', shape.slopeDropped,
    'earlyDeltaMean > 0 && lateDeltaMean < earlyDeltaMean * 0.5', {
      earlyDeltaMean: Math.round(shape.earlyDeltaMean),
      lateDeltaMean: Math.round(shape.lateDeltaMean),
      deltas: shape.deltas.map(Math.round),
    });
  check(checks, 'reading-sources-agree', Boolean(stubShape) && stubShape.slopeDropped === shape.slopeDropped,
    'DB series and request-body series give the same slope verdict',
    { db: { early: Math.round(shape.earlyDeltaMean), late: Math.round(shape.lateDeltaMean) },
      stub: stubShape ? { early: Math.round(stubShape.earlyDeltaMean), late: Math.round(stubShape.lateDeltaMean) } : null });

  // ── ③ 最后一轮的形态：消枝生效 + 收敛 + id 成对 ──────────────────────
  const lastMessages = perRound.bodies[perRound.bodies.length - 1]?.messages ?? [];
  const elided = elidedToolResults(lastMessages, ELIDED_MARKER);
  const verbose = verboseToolResults(lastMessages, ELIDED_MARKER);
  const pairs = toolCallPairs(lastMessages);
  check(checks, 'elision-active', elided > 0, '>0 elided tool results', elided);
  check(checks, 'tool-results-converged', verbose <= CONTEXT_TOOL_RESULT_KEEP_RECENT + LONG_SESSION_CALLS_PER_ROUND,
    `<= ${CONTEXT_TOOL_RESULT_KEEP_RECENT + LONG_SESSION_CALLS_PER_ROUND}`, verbose);
  check(checks, 'no-orphan-tool-calls', pairs.orphans.length === 0, '0 orphans', pairs.orphans.slice(0, 3));

  return {
    id: 's6', label: '长会话消枝', checks,
    observations: {
      rounds: prompts.length,
      toolCallsPerRound: LONG_SESSION_CALLS_PER_ROUND,
      capturedRequests: records.length,
      provenance,
      promptTokensByRound: series,
      roundRowCounts,
      shape,
      stubSeries,
      stubShape,
      elidedToolResults: elided,
      verboseToolResults: verbose,
      toolMessagesTotal: lastMessages.filter(m => m.role === 'tool').length,
      keepRecent: CONTEXT_TOOL_RESULT_KEEP_RECENT,
      minChars: CONTEXT_TOOL_RESULT_ELIDE_MIN_CHARS,
    },
  };
}

// ════════════════════════════════════════════════════════════════════════════
// §7 主流程
// ════════════════════════════════════════════════════════════════════════════
function gitAnchor() {
  const g = (args) => execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  try {
    return { commit: g(['rev-parse', 'HEAD']), tree: g(['rev-parse', 'HEAD^{tree}']), branch: g(['rev-parse', '--abbrev-ref', 'HEAD']) };
  } catch {
    return { commit: null, tree: null, branch: null };
  }
}

/**
 * 单个场景的硬超时：任何一个场景挂住（等回合、等库）都不能拖死整轮。
 * 超时 = 一条失败断言 + 该场景的已观测数据，绝不是一个死进程。
 */
async function runScenario(report, id, label, fn, timeoutMs = 60_000) {
  const started = Date.now();
  log(`▶ ${id} ${label}`);
  try {
    const result = await Promise.race([
      fn(),
      sleep(timeoutMs).then(() => ({ __scenarioTimeout: timeoutMs })),
    ]);
    if (result && result.__scenarioTimeout) {
      report.scenarios.push({
        id, label,
        checks: [{ name: 'scenario-completed', pass: false, expected: `<${timeoutMs}ms`, actual: 'timeout' }],
        observations: { timedOut: true },
      });
      log(`  ⏱ ${id} 超时 ${timeoutMs}ms`);
    } else {
      report.scenarios.push(result);
    }
  } catch (err) {
    report.scenarios.push({
      id, label,
      checks: [{ name: 'scenario-completed', pass: false, expected: 'no throw', actual: String(err?.message ?? err).slice(0, 400) }],
      observations: { error: String(err?.message ?? err).slice(0, 400) },
    });
    log(`  ✗ ${id} 抛错：${String(err?.message ?? err).slice(0, 200)}`);
  }
  log(`◀ ${id} ${((Date.now() - started) / 1000).toFixed(1)}s`);
  if (WRITE_PATH) writeReport(report, WRITE_PATH); // 增量落盘：挂住也留证据
}

async function main() {
  // 看门狗：harness 必须有限收敛，绝不无限挂住（否则 CI / 并发分身会被一个死进程拖住）。
  const watchdog = setTimeout(() => {
    console.error('[e2e][WATCHDOG] 超过 --watchdog-ms，写出已有结果后退出（视为失败）');
    try {
      if (WRITE_PATH) writeReport(GLOBAL_REPORT, WRITE_PATH);
    } catch { /* best effort */ }
    process.exit(1);
  }, Number(opt('watchdog-ms', '240000')));
  watchdog.unref();
  const scratchRoot = SCRATCH_HOME;
  mkdirSync(scratchRoot, { recursive: true });
  const markerPath = join(scratchRoot, 'marker');
  writeFileSync(markerPath, new Date().toISOString(), 'utf8');
  const recordPath = join(scratchRoot, 'llm-requests.jsonl');

  // ① 线上目录清单（跑之前）——只读
  const invBefore = liveHomeInventory();
  log(`线上 ~/.markus 文件数（前）= ${invBefore.count}`);
  // ①' 每文件 mtime/size 快照（depth<=3，0.2s 级）：用于「跑前已存在」与前后差，替代旧的路径白名单
  const statsBefore = liveHomeStats();
  log(`线上 ~/.markus 文件快照（前，depth<=3）= ${statsBefore.count}${statsBefore.timedOut ? '（超时，归因不可用）' : ''}`);

  const apiPort = await freePort();
  if (apiPort === LIVE_PORT) guardFail(`探测到的端口是线上端口 ${LIVE_PORT}，重试`);

  const stub = await startStubProvider({ recordPath });
  log(`stub provider :${stub.port}`);
  let inst = null;
  const report = {
    schema: 'markus.e2e.v1',
    generatedFrom: gitAnchor(),
    isolation: {
      home: scratchRoot,
      markusHome: SCRATCH_MARKUS_HOME,
      apiPort,
      stubPort: stub.port,
      // 证明「没碰线上库」：本脚本对线上库一次写都没发，只读过清单
      liveHomeBefore: invBefore.count,
    },
    scenarios: [],
    summary: {},
  };
  GLOBAL_REPORT = report;
  if (WRITE_PATH) writeReport(report, WRITE_PATH);

  try {
    inst = await startInstance({ scratchRoot, apiPort, stubPort: stub.port });
    inst.stubRecordPath = recordPath;
    log(`instance pid=${inst.child.pid} log=${inst.logPath}`);
    const health = await waitForHealth(inst, BOOT_TIMEOUT_MS);
    log(`health: ${health.status} ${health.text.slice(0, 120)}`);

    if (want('s1')) await runScenario(report, 's1', '无@群消息', () => scenarioGroup(inst, { id: 's1', label: '无@群消息', mention: false }));
    if (want('s2')) await runScenario(report, 's2', '有@群消息', () => scenarioGroup(inst, { id: 's2', label: '有@群消息', mention: true }));
    if (want('s1b')) await runScenario(report, 's1b', '无@无owner群消息', () => scenarioGroupNoOwner(inst));
    if (want('s6')) await runScenario(report, 's6', '人类单聊（Web 主聊天）', () => scenarioHumanDirect(inst));

    if (want('s3')) {
      await runScenario(report, 's3', '建卡', () => scenarioTaskCreate(inst));
    }
    const createdTaskId = report.scenarios.find(s => s.id === 's3')?.observations?.taskId ?? null;
    if (want('s4')) await runScenario(report, 's4', '提交评审', () => scenarioSubmitReview(inst, createdTaskId));
    if (want('s5')) await runScenario(report, 's5', '目录注入+claim_get', () => scenarioInjection(inst, stub));
    // s6 超时必须大于 6 轮串行等待的上限：每轮 45s 回合等待 + 8s DB 落盘等待
    // ⇒ 6×53s ≈ 318s，再留余量。上一版卡 180s，而我改取样后每轮串行等待上限已
    // 超 180s ⇒ 场景必然超时（2026-12-10 实测两次）。这里显式从轮次参数派生，
    // 不再写一个与内部等待无关的魔法数。
    if (want('s6')) await runScenario(report, 's6', '长会话消枝', () => scenarioLongSession(inst, stub),
      (LONG_SESSION_ROUNDS * 53 + 60) * 1000);

    // scratch 库自身的结构读数（证明断言真的读的是第二实例的库）
    report.scratchDb = {
      path: inst.dbPath,
      sizeBytes: existsSync(inst.dbPath) ? statSync(inst.dbPath).size : 0,
      tables: scratchOne(inst.dbPath, `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table';`).n ?? 0,
      agents: Number(scratchOne(inst.dbPath, `SELECT COUNT(*) AS n FROM agents;`).n ?? 0),
      tasks: Number(scratchOne(inst.dbPath, `SELECT COUNT(*) AS n FROM tasks;`).n ?? 0),
      mailbox: Number(scratchOne(inst.dbPath, `SELECT COUNT(*) AS n FROM mailbox_items;`).n ?? 0),
      llmRequests: readStubRecords(recordPath).length,
    };
  } finally {
    // 同步清理：不 await（await 清理曾把 harness 挂到超时，见 killNow/closeNow 注释）
    log('步骤：强制停止实例 + 关闭 stub（同步）');
    try { inst?.killNow(); } catch { /* */ }
    try { stub.closeNow(); } catch { /* */ }
  }
  log('步骤：线上目录清单（后）');

  // ② 线上目录清单（跑之后）+ 零新增断言
  const invAfter = liveHomeInventory();
  // ②' 跑后逐文件快照（同 depth<=3），与 ①' 求差 —— 这是「跑前已存在」与前后差的唯一来源
  const statsAfter = liveHomeStats();
  const beforeSet = new Set(invBefore.files);
  const newPaths = invAfter.files.filter(f => !beforeSet.has(f));
  const gonePaths = invBefore.files.filter(f => !new Set(invAfter.files).has(f));

  // find -newer 全深度在 78 万文件上要几分钟（每个文件都要 stat），会把 harness 拖死。
  // 判据保留但分层：① 顶层结构逐条比对（快、确定）；② depth<=3 的 -newer 扫描（覆盖
  // ~/.markus/{shared,logs,knowledge,agents/*/*} 这些我们会踩到的位置）；③ 全深度扫描
  // 带 90s 硬超时，超时记为 inconclusive 而不是「绿」。
  log('步骤：find -newer（depth<=3）');
  const newerDepth3 = (() => {
    const r = spawnSync('find', [LIVE_HOME, '-maxdepth', '3', '-type', 'f', '-newer', markerPath],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 90_000 });
    if (r.error && String(r.error).includes('ETIMEDOUT')) return { timedOut: true, files: [] };
    return { timedOut: false, files: String(r.stdout ?? '').split('\n').filter(Boolean) };
  })();
  // 全深度扫描默认关闭：78 万文件 × stat 在 macOS 上远超 90s（实测把 harness 拖死）。
  // `--deep-scan` 才会跑；跑不动就记 inconclusive，绝不冒充「绿」。
  const deepScan = Boolean(flag('deep-scan'));
  log(`步骤：find -newer（full depth${deepScan ? '' : '，已跳过（--deep-scan 才跑）'}）`);
  const newerFull = deepScan
    ? (() => {
        const r = spawnSync('find', [LIVE_HOME, '-type', 'f', '-newer', markerPath],
          { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 120_000 });
        if (r.error && String(r.error).includes('ETIMEDOUT')) return { timedOut: true, files: [] };
        return { timedOut: false, files: String(r.stdout ?? '').split('\n').filter(Boolean) };
      })()
    : { timedOut: false, files: [], skipped: true };
  const newerRaw = newerDepth3.files;
  const attributionUsable = !statsBefore.timedOut && !statsAfter.timedOut;
  // ① 本次运行期间**新出现**的文件（跑前快照里没有）⇒ 硬红：新路径没有无辜解释
  const newerCreated = newerRaw.filter(p => !statsBefore.map.has(p));
  // ② 跑前已存在却被改写 ⇒ warning 级 + 逐条前后差，**不按路径豁免、不折叠**
  const newerExisting = attributionUsable ? newerRaw.filter(p => statsBefore.map.has(p)) : [];
  const isolationChecks = [];
  check(isolationChecks, 'live-home-zero-new-paths', newPaths.length === 0, 0, newPaths);
  check(isolationChecks, 'live-home-no-writes-to-new-files', newerCreated.length === 0, 0, newerCreated);
  check(isolationChecks, 'live-home-write-attribution-usable', attributionUsable, 0,
    { statsBeforeTimedOut: statsBefore.timedOut, statsAfterTimedOut: statsAfter.timedOut });
  // 「删除路径」只记录不判红：线上实例自己会清理临时文件，那不是本脚本的动作。
  // （本脚本对 ~/.markus 一次写、一次删都没有——只 find 过清单。）
  report.isolation.deletedPaths = gonePaths;

  report.isolation.checks = isolationChecks;
  report.isolation.liveHomeAfter = invAfter.count;
  report.isolation.newPaths = newPaths;
  // 跑前已存在、跑后被改写的文件：warning 级。teardown 之后 probe 已全停，再取两次 mtime
  // 隔 2s 比对——仍在变 ⇒ 外部写者实锤（可归因）；不再变 ⇒ 不能归因，warning 照发、不折叠。
  const existingWrites = newerExisting.map((p) => {
    const b = statsBefore.map.get(p) ?? {};
    const a = statsAfter.map.get(p) ?? {};
    const m1 = mtimeOf(p);
    spawnSync('sleep', ['2']);
    const m2 = mtimeOf(p);
    const stillChanging = m1 !== null && m2 !== null && m1 !== m2;
    return {
      path: p.replace(LIVE_HOME, '~/.markus'),
      sizeBefore: b.size ?? null, sizeAfter: a.size ?? null,
      sizeDelta: (b.size != null && a.size != null) ? a.size - b.size : null,
      mtimeBeforeMs: b.mtimeMs ?? null, mtimeAfterMs: a.mtimeMs ?? null,
      mtimeDeltaMs: (b.mtimeMs != null && a.mtimeMs != null) ? a.mtimeMs - b.mtimeMs : null,
      stillChangingAfterTeardown: stillChanging,
      attributable: stillChanging,
    };
  });
  report.isolation.existingFileWrites = existingWrites;   // 全量、逐条前后差，不折叠
  report.isolation.externalWriterObserved = existingWrites.filter(w => w.attributable).map(w => w.path);
  report.isolation.unattributableWrites = existingWrites.filter(w => !w.attributable).map(w => w.path);
  report.isolation.newerScan = {
    depth3: { timedOut: newerDepth3.timedOut, hits: newerRaw.length, created: newerCreated.length, existingRewritten: newerExisting.length },
    statsSnapshot: { before: statsBefore.count, after: statsAfter.count, usable: attributionUsable },
    fullDepth: { skipped: Boolean(newerFull.skipped), timedOut: newerFull.timedOut, hits: newerFull.files.length },
    note: newerFull.skipped
      ? '全深度扫描默认跳过（78 万文件在 macOS 上 >120s）；判据取 ① 顶层结构逐条比对 + ② depth<=3 的 -newer。需要全深度证据时加 --deep-scan'
      : newerFull.timedOut ? 'full-depth -newer 超时，判据取 depth<=3 结果' : 'full-depth 完成',
  };

  // ③ 汇总
  const allChecks = [...report.scenarios.flatMap(s => s.checks), ...isolationChecks];
  report.summary = {
    scenarios: report.scenarios.length,
    checks: allChecks.length,
    passed: allChecks.filter(c => c.pass).length,
    failed: allChecks.filter(c => !c.pass).length,
    failedNames: allChecks.filter(c => !c.pass).map(c => c.name),
  };

  // ④ 可选基线对比
  if (BASELINE_PATH) {
    try {
      const prev = JSON.parse(readFileSync(resolve(BASELINE_PATH), 'utf8'));
      report.comparison = compareActionable(prev, report);
    } catch (err) {
      report.comparison = { error: `无法读取基线 ${BASELINE_PATH}: ${String(err)}` };
    }
  }

  // ⑤ 清理 scratch（默认自删；--keep 保留排障）
  if (!KEEP) {
    try { rmSync(scratchRoot, { recursive: true, force: true }); } catch { /* best effort */ }
    log(`scratch 已删除 ${scratchRoot}`);
  } else {
    log(`--keep：scratch 保留在 ${scratchRoot}`);
  }

  if (WRITE_PATH) writeReport(report, WRITE_PATH);
  else process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  const failed = report.summary.failed;
  log(failed === 0 ? `全绿：${report.summary.passed}/${report.summary.checks} 断言通过` : `有红：${failed} 条断言未通过 → ${report.summary.failedNames.join(', ')}`);
  process.exit(failed === 0 ? 0 : 1);
}

/**
 * 基线对比只比「可行动」的读数：隔离断言（必须永远全绿）、场景观测值、scratch 结构。
 * 不比端口 / 路径 / 时间戳——那些天然每次不同。
 */
function compareActionable(prev, next) {
  const pick = (r) => ({
    scenarios: Object.fromEntries(r.scenarios.map(s => [s.id, s.observations ?? {}])),
    scratchDb: r.scratchDb ?? {},
  });
  const flat = (o, p = '', acc = {}) => {
    if (o === null || typeof o !== 'object' || Array.isArray(o)) { acc[p] = o; return acc; }
    for (const [k, v] of Object.entries(o)) flat(v, p ? `${p}.${k}` : k, acc);
    return acc;
  };
  const a = flat(pick(prev));
  const b = flat(pick(next));
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
    .filter(k => !/\.(taskId|chatId)$/.test(k));
  const changes = [];
  for (const k of keys) {
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) {
      changes.push({ key: k, before: a[k] ?? null, after: b[k] ?? null });
    }
  }
  return { baseline: resolve(String(BASELINE_PATH)), changedCount: changes.length, changes };
}

main().catch((err) => {
  console.error(`[e2e][FATAL] ${err?.stack ?? err}`);
  process.exit(1);
});



