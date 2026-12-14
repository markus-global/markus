/**
 * fixtures/long-session.mjs — T3 的可复现「长会话」夹具
 *
 * 为什么要有它
 *   「同一会话连跑 6 轮，看 promptTokens 斜率」是 T3 的 L2 判据。每张卡各自即兴造一个
 *   长会话，读数就不可比：轮数、工具输出大小、轮间行为都不同，斜率差异分不清是改造生效
 *   还是夹具变了。所以夹具集中在这里，harness 只负责驱动。
 *
 * 复用方式
 *   import { LONG_SESSION_ROUNDS, longSessionPrompts, estimatePromptTokens, seriesShape,
 *            verboseToolResults, elidedToolResults } from '../fixtures/long-session.mjs';
 *
 * 两条刻意的设计约束
 *   1. 每轮必须产出一个「大工具结果」（≥ CONTEXT_TOOL_RESULT_ELIDE_MIN_CHARS=2000 字符），
 *      否则消枝根本不该触发 —— 用小结果夹具去验消枝，绿了也证明不了任何事（会撒谎的夹具）。
 *   2. provider 是 stub，没有 tokenizer。它上报的 prompt_tokens 由**请求体字符数**折算
 *      （chars/4），是**确定性代理值**，不是厂商分词。凡引用这个读数的地方都必须写明
 *      「代理值」，否则会被当成真实计费读数。
 */

/** 连跑多少轮。6 轮 = 前/后各半，足够看出斜率变化。 */
export const LONG_SESSION_ROUNDS = 6;

/** 每轮由 stub 触发的那一次工具调用。`seq 1 1200` ≈ 4.6KB 输出，稳过 2000 字符门槛。 */
export const LONG_SESSION_TOOL = 'shell_execute';
export const LONG_SESSION_TOOL_ARGS = { command: 'seq 1 1200' };

/**
 * 每轮发几个工具调用。
 *
 * 为什么不是一个：`CONTEXT_TOOL_RESULT_KEEP_RECENT = 8`，一轮只产 1 条大结果的话，
 * 6 轮一共才 6 条 < 8，消枝**根本不该触发** —— 这样的夹具跑绿了也只能证明「没生效」。
 * 一轮 4 条（真实 tool loop 的常态，设计稿实测单回合 200+ 次 shell）⇒ 第 3 轮起越过
 * keepRecent 窗口，斜率才可能真的下降。**夹具必须大到能让被测机制启动。**
 *
 * 2026-12-10 复核修正：原来每轮 `seq 1 4000`（≈19KB）。实测 stub 模型走
 * `DEFAULT_CONTEXT_WINDOW_FALLBACK = 32_768`，而 agent 固定前缀（system+tools）已占
 * ~28k token ⇒ 第 1 轮就 `[CONTEXT 114.7% used]` 溢出，回合被切碎、轮次标记在历史里
 * 丢失，s6 在 180s 超时。**夹具把自己撑爆了，不是消枝坏了。**
 * 现改为 `seq 1 1200`（≈4.6KB，仍远超 minChars=2000）：24 条 × 4.6KB ≈ 110KB ≈ 28k
 * token，叠加前缀仍在真实模型窗口内，同时每轮增量足够大（≈18KB/轮）到斜率可观测。
 */
export const LONG_SESSION_CALLS_PER_ROUND = 4;

/** 消枝 stub 的前缀（与 packages/core/src/tool-result-elision.ts 的 ELIDED_MARKER 一致）。 */
export const ELIDED_MARKER = '[tool result elided';

/**
 * 第 i 轮（0-based）的提示。措辞固定，保证各轮之间只差历史长度。
 *
 * 每轮的轮次标记 `第 N/M 轮` 是**归因用的身份**，不是装饰：见 `roundOfRequest`。
 */
export function longSessionPrompts(rounds = LONG_SESSION_ROUNDS) {
  return Array.from({ length: rounds }, (_, i) =>
    `L2 长会话夹具 第 ${i + 1}/${rounds} 轮：用 ${LONG_SESSION_TOOL} 跑一次清单，然后只回一行摘要（不要复述输出）。`);
}

/** 轮次标记。夹具与归因函数共用同一个正则，避免两处措辞漂移。 */
export const ROUND_MARKER_RE = /长会话夹具 第 (\d+)\/(\d+) 轮/;

/**
 * 这个请求属于夹具的第几轮（0-based），不属于任何一轮则返回 -1。
 *
 * 为什么必须按内容归因，不能按到达序号：
 *   2026-12-10 复核实测同一 commit 连跑 3 次，「按窗口内最后一个带 tool 的请求」的取法
 *   2/3 次给出不同形状（RunA 序列首点 20490、perRoundRecordIndex[0]=6，比另一次多捕获
 *   一个启动期请求）。根因是**回合边界靠「POST 返回后立刻数记录数」推的，而回合是异步的**
 *   —— 启动期/心跳多一个请求，后面每个索引整体偏移。这种观测换一次时序就换一个结论，
 *   不是被测机制不稳定，是量具不稳定。
 *
 * 做法：历史是 append-only，第 k 轮请求里必然含第 k 轮的标记，且**不含**第 k+1 轮标记。
 * 取历史里出现过的**最大**轮次编号即该请求所属轮次。启动/心跳/其他场景的请求没有标记
 * ⇒ 返回 -1 被排除，与它们什么时候到达无关。
 */
export function roundOfRequest(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  let max = -1;
  for (const m of messages) {
    if (!m || m.role !== 'user') continue;
    const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
    const hit = ROUND_MARKER_RE.exec(text);
    if (!hit) continue;
    const n = Number(hit[1]);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max - 1; // 1-based 标记 → 0-based 轮号
}

/**
 * 每轮一个读数：取该轮**最后一次**请求（历史最全的那次）的 body。
 *
 * 返回 `{ bodies, indexes, missing }`：`bodies[k]` 是第 k 轮的最后一次请求体，
 * `indexes[k]` 是它在传入数组里的位置（证据用），`missing` 是没观测到的轮号。
 * 轮次之间互不依赖，所以缺一轮不会像旧实现那样把后面的读数整体错位。
 */
export function lastRequestPerRound(records, rounds = LONG_SESSION_ROUNDS) {
  const bodies = new Array(rounds).fill(null);
  const indexes = new Array(rounds).fill(-1);
  records.forEach((rec, i) => {
    const k = roundOfRequest(rec?.body);
    if (k < 0 || k >= rounds) return;
    bodies[k] = rec.body;          // 后出现的同轮请求覆盖前一条 = 该轮最后一次
    indexes[k] = i;
  });
  const missing = [];
  for (let k = 0; k < rounds; k++) if (bodies[k] === null) missing.push(k + 1);
  return { bodies, indexes, missing };
}

/**
 * 确定性 prompt 大小代理：请求体字符数 / 4，向上取整，且不低于 1。
 *
 * 为什么不真分词：stub 不加载 tokenizer（也不该加载——那会把验收绑到某个模型族的分词
 * 细节上）。斜率判据只关心**同一条曲线在改造前后的形状**，线性代理足以支撑；绝对值
 * 不可用于任何计费结论。
 */
export function estimatePromptTokens(body) {
  const raw = JSON.stringify(body ?? {});
  return Math.max(1, Math.ceil(raw.length / 4));
}

/**
 * 把序列切成「消枝前 / 消枝后」两段，返回每段的「每轮增量」均值。
 *
 * 为什么看增量而不是绝对值：绝对值里含着系统提示、工具表等固定前缀（不随轮数增长，也
 * 不该被消枝影响），且固定前缀实测就占 ~115KB（≈28k token）。判据是「后半程每轮涨得比
 * 前半程少」= 斜率下降，而不是「后半程更小」（后者因固定前缀永远不成立）。
 *
 * 分段位置是**机制决定**的，不是调参：`CONTEXT_TOOL_RESULT_KEEP_RECENT = 8`、每轮
 * `CALLS_PER_ROUND` 条结果 ⇒ 只有历史里 eligible（当前回合以外）的结果超过 8 条时，消枝
 * 才可能开始生效，即第 3 轮末。所以「前两个增量」必然是**未消枝的纯增长**，拿来当基线；
 * 「最后两个增量」是消枝已生效后的形状。这两段有重叠也不影响结论——基线塌陷才是判据。
 *
 * 旧实现用「去掉 warmup 后前后两半」的动态切分，在 5 个增量时 early 只剩 1 个点，噪点
 * 直接决定绿红（复审实测同一 commit 3 跑 2 绿 1 红）。改成固定语义分段后，两段各自
 * 取均值，单点噪点无法翻转结论。
 *
 * @param {number[]} series 每轮一次的读数（该轮最后一次调用的 promptTokens）
 */
export function seriesShape(series) {
  const n = series.length;
  const deltas = [];
  for (let i = 1; i < n; i++) deltas.push(series[i] - series[i - 1]);
  const mean = (xs) => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
  const early = deltas.slice(0, 2);        // 消枝未生效：纯增长基线
  const late = deltas.slice(-2);          // 消枝已生效：应收敛
  const earlyMean = mean(early);
  const lateMean = mean(late);
  return {
    rounds: n,
    firstHalfMeanTokens: mean(series.slice(0, Math.floor(n / 2))),
    secondHalfMeanTokens: mean(series.slice(Math.floor(n / 2))),
    deltas,
    earlyDeltaMean: earlyMean,
    lateDeltaMean: lateMean,
    // 判据：后半程每轮增量不到前半程的一半（0 或负增量 = 已收敛，也算通过）。
    // 另需基线确实在涨（earlyMean > 0），否则「两个都不涨」会被误判为斜率下降。
    slopeDropped: earlyMean > 0 && lateMean < earlyMean * 0.5,
  };
}

/** 一次请求里「还没被消枝」的工具结果条数 —— 用来断言收敛到 keepRecent。 */
export function verboseToolResults(messages, marker = ELIDED_MARKER) {
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => m && m.role === 'tool' && !String(m.content ?? '').startsWith(marker))
    .length;
}

/** 同一个请求里被消枝的工具结果条数。 */
export function elidedToolResults(messages, marker = ELIDED_MARKER) {
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => m && m.role === 'tool' && String(m.content ?? '').startsWith(marker))
    .length;
}

/** 工具结果是否成对：每个 assistant 的 tool_call id 都要有 tool 消息回答。 */
export function toolCallPairs(messages) {
  const called = [];
  const answered = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    for (const tc of m?.tool_calls ?? []) called.push(tc.id);
    if (m?.role === 'tool' && m.tool_call_id) answered.push(m.tool_call_id);
  }
  return { called, answered, orphans: called.filter((id) => !answered.includes(id)) };
}
