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

/** 每轮由 stub 触发的那一次工具调用。`seq 1 4000` ≈ 19KB 输出，稳稳越过 2000 字符。 */
export const LONG_SESSION_TOOL = 'shell_execute';
export const LONG_SESSION_TOOL_ARGS = { command: 'seq 1 4000' };

/**
 * 每轮发几个工具调用。
 *
 * 为什么不是一个：`CONTEXT_TOOL_RESULT_KEEP_RECENT = 8`，一轮只产 1 条大结果的话，
 * 6 轮一共才 6 条 < 8，消枝**根本不该触发** —— 这样的夹具跑绿了也只能证明「没生效」。
 * 一轮 4 条（真实 tool loop 的常态，设计稿实测单回合 200+ 次 shell）⇒ 第 3 轮起越过
 * keepRecent 窗口，斜率才可能真的下降。**夹具必须大到能让被测机制启动。**
 */
export const LONG_SESSION_CALLS_PER_ROUND = 4;

/** 消枝 stub 的前缀（与 packages/core/src/tool-result-elision.ts 的 ELIDED_MARKER 一致）。 */
export const ELIDED_MARKER = '[tool result elided';

/** 第 i 轮（0-based）的提示。措辞固定，保证各轮之间只差历史长度。 */
export function longSessionPrompts(rounds = LONG_SESSION_ROUNDS) {
  return Array.from({ length: rounds }, (_, i) =>
    `L2 长会话夹具 第 ${i + 1}/${rounds} 轮：用 ${LONG_SESSION_TOOL} 跑一次清单，然后只回一行摘要（不要复述输出）。`);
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
 * 把序列切成前后两半，返回每半的「每轮增量」均值。
 *
 * 为什么看增量而不是绝对值：绝对值里含着系统提示、工具表等固定前缀（不随轮数增长，也
 * 不该被消枝影响）。判据是「后半程每轮涨得比前半程少」= 斜率下降，而不是「后半程更小」
 * （后者因为固定前缀的存在永远不成立）。
 *
 * @param {number[]} series 每轮一次的读数（该轮「带工具结果那次调用」的 promptTokens）
 */
export function seriesShape(series) {
  const n = series.length;
  const deltas = [];
  for (let i = 1; i < n; i++) deltas.push(series[i] - series[i - 1]);
  const mean = (xs) => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
  // keepRecent(8) 的暖机期：窗口没填满之前，增量必然≈「新增一条结果」，那不是斜率。
  const warmup = Math.min(2, deltas.length);
  const dHalf = Math.max(warmup + 1, Math.floor(deltas.length / 2));
  const early = deltas.slice(warmup, dHalf);
  const late = deltas.slice(dHalf);
  return {
    rounds: n,
    firstHalfMeanTokens: mean(series.slice(0, Math.floor(n / 2))),
    secondHalfMeanTokens: mean(series.slice(Math.floor(n / 2))),
    deltas,
    earlyDeltaMean: mean(early),
    lateDeltaMean: mean(late),
    // 判据：后半程每轮增量不到前半程的一半（0 增量 = 已完全收敛，也算通过）。
    slopeDropped: late.length > 0 && mean(late) < mean(early) * 0.5,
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
