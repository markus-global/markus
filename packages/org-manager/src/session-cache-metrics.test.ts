/**
 * session-cache-metrics —— 按会话的缓存命中率口径取证。
 *
 * 两件事必须被锁死：
 *  1. **与 core 同一个口径**：同一组 token 喂给 `promptSide()` 与 core 导出的
 *     `computeCacheHitRate()`，两种 provider 形状（OpenAI 兼容 / Anthropic）都必须
 *     得到同一个比率 —— 否则 org-manager 就是在维护第二套定义。
 *  2. **「没测量」≠「0%」**：provider 没报 promptTokens 的行不进分母，
 *     全部未报时会话的 `cacheHitRate` 必须是 `null`。
 */
import { describe, it, expect } from 'vitest';
import { computeCacheHitRate } from '@markus/core';
import {
  aggregateSessionCache, promptSide, createSessionCacheRepo,
  snapshotInheritedUsage, mergeInheritedUsage, inheritedUsageOf,
} from './session-cache-metrics.js';

function row(over: Partial<{ prompt: number | null; cache_read: number; cache_write: number; provider: string | null; created_at: string | null }> = {}) {
  return {
    prompt: 1000 as number | null,
    cache_read: 900,
    cache_write: 0,
    provider: 'deepseek' as string | null,
    created_at: '2026-12-15T10:00:00.000Z',
    ...over,
  };
}

describe('session cache 口径 = core 的口径', () => {
  it('OpenAI 兼容形状：分母就是 promptTokens（cached 已在其中）', () => {
    const m = aggregateSessionCache('cs_x', [row({ prompt: 1000, cache_read: 900, provider: 'openai' })]);
    expect(m.promptTokensTotal).toBe(1000);
    expect(m.cacheHitRate).toBeCloseTo(0.9);
    // 与 core 同一组输入的比率一致
    expect(m.cacheHitRate).toBeCloseTo(
      computeCacheHitRate({ provider: 'openai', promptTokens: 1000, cacheReadTokens: 900, cacheWriteTokens: 0 })!,
    );
  });

  it('Anthropic 形状：分母 = input + cacheRead + cacheWrite', () => {
    const m = aggregateSessionCache('cs_x', [
      row({ prompt: 1000, cache_read: 6000, cache_write: 200, provider: 'anthropic' }),
    ]);
    expect(m.promptTokensTotal).toBe(7200);
    expect(m.cacheHitRate).toBeCloseTo(6000 / 7200);
    expect(m.cacheHitRate).toBeCloseTo(
      computeCacheHitRate({ provider: 'anthropic', promptTokens: 1000, cacheReadTokens: 6000, cacheWriteTokens: 200 })!,
    );
  });

  it('default-routing rows without provider still use the Anthropic denominator via routeLabel', () => {
    const m = aggregateSessionCache('cs_x', [
      { ...row({ prompt: 1000, cache_read: 6000, cache_write: 200, provider: null }), route_label: 'anthropic/claude-sonnet-4-5' } as never,
    ]);
    expect(m.promptTokensTotal).toBe(7200);
    expect(m.cacheHitRate).toBeCloseTo(6000 / 7200);
    expect(m.cacheHitRate).toBeCloseTo(
      computeCacheHitRate({ provider: 'anthropic', promptTokens: 1000, cacheReadTokens: 6000, cacheWriteTokens: 200 })!,
    );
  });

  it('promptSide 与 core 逐形状对齐（core 口径变了这里会红）', () => {
    for (const provider of ['openai', 'deepseek', 'openrouter', 'markus', 'anthropic', 'claude-3', undefined]) {
      for (const [p, r, w] of [[1000, 900, 0], [0, 500, 100], [12345, 0, 0], [10, 999, 555]]) {
        const side = promptSide(provider, p, r, w);
        const core = computeCacheHitRate({ provider, promptTokens: p, cacheReadTokens: r, cacheWriteTokens: w });
        if (core === null) {
          expect(side).toBe(0);
        } else {
          // core 的比率 = read / denom ⇒ denom = read / rate（read > 0 时精确）
          if (r > 0 && core > 0) expect(Math.min(1, r / side)).toBeCloseTo(core, 10);
        }
      }
    }
  });
});

describe('aggregateSessionCache', () => {
  it('token 加权：按 Σread / Σ分母，不是每次调用比率的平均', () => {
    const m = aggregateSessionCache('cs_x', [
      row({ prompt: 1000, cache_read: 1000, provider: 'openai' }),   // 100%
      row({ prompt: 99_000, cache_read: 0, provider: 'openai' }),    // 0%
    ]);
    expect(m.llmCalls).toBe(2);
    expect(m.cacheHitSamples).toBe(2);
    expect(m.cacheHitRate).toBeCloseTo(1000 / 100_000); // 而不是 (1 + 0) / 2 = 0.5
  });

  it('provider 没报 promptTokens 的行不进分母，只计入调用数与 cache 读', () => {
    const m = aggregateSessionCache('cs_x', [
      row({ prompt: null, cache_read: 500, provider: 'openai' }),
      row({ prompt: 2000, cache_read: 1000, provider: 'openai' }),
    ]);
    expect(m.llmCalls).toBe(2);
    expect(m.cacheHitSamples).toBe(1);
    expect(m.promptTokensTotal).toBe(2000);
    expect(m.cacheHitRate).toBeCloseTo(0.5);
    expect(m.cacheReadTokens).toBe(1500);
  });

  it('全部未报 ⇒ hitRate 是 null（未知），不是 0', () => {
    const m = aggregateSessionCache('cs_x', [row({ prompt: null, cache_read: 0 })]);
    expect(m.cacheHitRate).toBeNull();
    expect(m.cacheHitSamples).toBe(0);
  });

  it('promptTokens 为 0（适配器把缺失 usage 归一成 0）也算未知，不是测量样本', () => {
    const m = aggregateSessionCache('cs_x', [
      { ...row({ prompt: 0, cache_read: 0 }), context_used_pct: 0 } as never,
      { ...row({ prompt: 25, cache_read: 20 }), context_used_pct: 1 } as never,
    ]);
    expect(m.llmCalls).toBe(2);
    expect(m.cacheHitSamples).toBe(1);
    expect(m.cacheHitRate).toBeCloseTo(20 / 25);
    expect(m.contextUsedPct).toBe(1);
  });

  it('Anthropic 的全缓存行 input_tokens 可以是 0，有 cache_read 时仍是已测量', () => {
    const m = aggregateSessionCache('cs_x', [
      row({ prompt: 0, cache_read: 60_000, cache_write: 100, provider: 'anthropic' }),
    ]);
    expect(m.cacheHitSamples).toBe(1);
    expect(m.promptTokensTotal).toBe(60_100);
    expect(m.cacheHitRate).toBeCloseTo(60_000 / 60_100);
  });

  it('没有任何 llm 行 ⇒ 空读数 + null', () => {
    const m = aggregateSessionCache('cs_empty', []);
    expect(m).toMatchObject({ llmCalls: 0, cacheHitRate: null, cacheHitSamples: 0, lastLlmAt: null });
  });

  it('lastLlmAt 取最新一行', () => {
    const m = aggregateSessionCache('cs_x', [
      row({ created_at: '2026-12-14T00:00:00.000Z' }),
      row({ created_at: '2026-12-15T09:00:00.000Z' }),
    ]);
    expect(m.lastLlmAt).toBe('2026-12-15T09:00:00.000Z');
  });

  it('aggregates turn count, step count, duration-based tok/s and total tokens for the footer', () => {
    const m = aggregateSessionCache('cs_x', [
      { ...row({ prompt: 1000, cache_read: 900 }), output: 200, duration_ms: 1000 } as never,
      { ...row({ prompt: 3000, cache_read: 3000 }), output: 400, duration_ms: 2000 } as never,
    ], 4);
    expect(m.turnCount).toBe(4);
    expect(m.stepCount).toBe(2);
    expect(m.durationMs).toBe(3000);
    expect(m.tokensPerSec).toBeCloseTo(200); // 600 output / 3s
    expect(m.totalTokens).toBe(m.promptTokensTotal + m.outputTokens);
  });

  it('TPS excludes the wall time of legacy usage-less rows (the 17 vs 79 tok/s case)', () => {
    const m = aggregateSessionCache('cs_x', [
      // 91 pre-fix local calls: real duration, no provider usage → output is unknown (0)
      { ...row({ prompt: 0, cache_read: 0 }), output: 0, duration_ms: 212_192 } as never,
      // 10 post-fix calls: 4,548 output over 57,595 ms of reported calls
      { ...row({ prompt: 400_000, cache_read: 390_000 }), output: 2_000, duration_ms: 23_064 } as never,
      { ...row({ prompt: 300_000, cache_read: 290_000 }), output: 1_500, duration_ms: 20_000 } as never,
      { ...row({ prompt: 278_580, cache_read: 260_000 }), output: 1_048, duration_ms: 14_531 } as never,
    ]);
    expect(m.durationMs).toBe(269_787); // 模型用时 keeps the full real wall time
    expect(m.reportedDurationMs).toBe(57_595);
    expect(m.tokensPerSec).toBeCloseTo(79.0, 1);
    expect(m.tokensPerSecBasis).toBe('request');
  });

  it('uses provider generation timing for TPS when available (excludes prompt prefill)', () => {
    const m = aggregateSessionCache('cs_x', [
      { ...row({ prompt: 30, cache_read: 0 }), output: 80, duration_ms: 760, generation_duration_ms: 630 } as never,
    ]);
    expect(m.tokensPerSec).toBeCloseTo(127.0, 1); // 80 / 0.63 s, not 80 / 0.76 s (105)
    expect(m.tokensPerSecBasis).toBe('generation');
    expect(m.generationDurationMs).toBe(630);
  });

  it('TPS uses the latest turn only after a model switch (old model timing cannot stick)', () => {
    const m = aggregateSessionCache('cs_x', [
      // Old qwen turn: generation timing exists and would dominate an all-session average.
      { ...row({ prompt: 1000, cache_read: 900 }), output: 1_000, duration_ms: 1_000, generation_duration_ms: 500, work_unit_ref: 'session:cs_x:r1' } as never,
      // Latest deepseek turn: request durations, no generation timing.
      { ...row({ prompt: 2000, cache_read: 1_000 }), output: 100, duration_ms: 200, work_unit_ref: 'session:cs_x:r2' } as never,
      { ...row({ prompt: 3000, cache_read: 1_000 }), output: 100, duration_ms: 300, work_unit_ref: 'session:cs_x:r2' } as never,
    ]);
    expect(m.outputTokens).toBe(1_200);
    expect(m.durationMs).toBe(1_500); // session totals stay cumulative
    expect(m.tokensPerSec).toBe(400); // 200 output / 0.5s of the latest turn
    expect(m.tokensPerSecBasis).toBe('request');
  });

  it('uses generation timing when the latest turn has it', () => {
    const m = aggregateSessionCache('cs_x', [
      { ...row(), output: 100, duration_ms: 1_000, work_unit_ref: 'session:cs_x:r1' } as never,
      { ...row(), output: 80, duration_ms: 500, generation_duration_ms: 400, work_unit_ref: 'session:cs_x:r2' } as never,
    ]);
    expect(m.tokensPerSec).toBe(200);
    expect(m.tokensPerSecBasis).toBe('generation');
  });

  it('returns unknown speed when the latest turn has no usage-reported output (not the old turn speed)', () => {
    const m = aggregateSessionCache('cs_x', [
      { ...row(), output: 100, duration_ms: 1_000, work_unit_ref: 'session:cs_x:r1' } as never,
      { ...row({ prompt: null, cache_read: 0 }), output: 0, duration_ms: 1_000, work_unit_ref: 'session:cs_x:r2' } as never,
    ]);
    expect(m.tokensPerSec).toBeNull();
    expect(m.tokensPerSecBasis).toBeNull();
  });

  it('captures the latest request prompt and summed tool time for the click dialogs', () => {
    const m = aggregateSessionCache('cs_x', [
      { ...row({ prompt: 1000, cache_read: 900 }), output: 10, duration_ms: 500, context_window: 1_000_000, context_used_pct: 5 } as never,
      { ...row({ prompt: 2000, cache_read: 1000 }), output: 20, duration_ms: 500, context_window: 1_000_000, context_used_pct: 6 } as never,
    ], 2, 400);
    expect(m.contextUsedTokens).toBe(2000);
    expect(m.toolMs).toBe(400);
    expect(m.contextWindow).toBe(1_000_000);
    expect(m.contextUsedPct).toBe(6);
  });

  it('collects distinct resolved provider/model route labels for the turn-usage popover', () => {
    const m = aggregateSessionCache('cs_x', [
      { ...row({ provider: 'deepseek' }), route_label: 'deepseek/deepseek-v4-flash' } as never,
      { ...row({ provider: 'markus' }), model: 'deepseek-v4-flash' } as never,
      { ...row({ provider: 'deepseek' }) } as never,
    ]);
    expect(m.routes).toEqual(['deepseek/deepseek-v4-flash', 'markus/deepseek-v4-flash', 'deepseek']);
  });
});

describe('createSessionCacheRepo', () => {
  it('SQL 失败时降级为空读数，而不是抛错', () => {
    const repo = createSessionCacheRepo({
      prepare: () => ({
        all: () => {
          throw new Error('no such table');
        },
      }),
    });
    const m = repo.forSession('cs_x');
    expect(m.llmCalls).toBe(0);
    expect(m.cacheHitRate).toBeNull();
  });

  it('把 sessionId 作为绑定参数传给 SQL（不拼字符串）', () => {
    let bound: unknown[] = [];
    const repo = createSessionCacheRepo({
      prepare: () => ({
        all: (...params: unknown[]) => {
          bound = params;
          return [row({ prompt: 1000, cache_read: 750 })];
        },
      }),
    });
    const m = repo.forSession('cs_abc');
    expect(bound).toEqual(['cs_abc']);
    expect(m.sessionId).toBe('cs_abc');
    expect(m.cacheHitRate).toBeCloseTo(0.75);
  });

  it('forMessage：绑定 sessionId 与 messageId（不重用编号占位符），并把该轮行折成读数', () => {
    let bound: unknown[] = [];
    const repo = createSessionCacheRepo({
      prepare: () => ({
        all: (...params: unknown[]) => {
          bound = params;
          return [row({ prompt: 1000, cache_read: 500 }), row({ prompt: 2000, cache_read: 1500 })];
        },
      }),
    });
    const m = repo.forMessage('cs_abc', 'cm_xyz');
    // SQL binds the messageId twice because it appears in both branches of
    // the UNION (the previous ?1/?2 form crashed the runtime SQLite binding
    // with "column index out of range"). Assert three positional values.
    expect(bound).toEqual(['cs_abc', 'cm_xyz', 'cm_xyz']);
    expect(m.llmCalls).toBe(2);
    expect(m.cacheHitRate).toBeCloseTo(2000 / 3000);
  });

  it('forMessage：SQL 失败时降级为空读数（llmCalls=0）——调用方据此不画徽章', () => {
    const repo = createSessionCacheRepo({
      prepare: () => ({
        all: () => {
          throw new Error('no such table: execution_stream_logs');
        },
      }),
    });
    const m = repo.forMessage('cs_x', 'cm_x');
    expect(m.llmCalls).toBe(0);
    expect(m.cacheHitRate).toBeNull();
  });

  it('forMessage：老的无 execution-stream 链接的纯文本回复按回合 rN 回退归属；用户消息不继承', () => {
    const prepared: string[] = [];
    const repo = createSessionCacheRepo({
      prepare: (sql: string) => ({
        all: () => {
          prepared.push(sql);
          if (sql.includes('SELECT id, role, metadata FROM chat_messages')) {
            return [
              { id: 'cm_u', role: 'user', metadata: null },
              { id: 'cm_a', role: 'assistant', metadata: null },
            ];
          }
          if (sql.includes('w.ref = ?')) {
            return [{
              ...row({ prompt: 1000, cache_read: 500 }),
              output: 10, duration_ms: 1000,
            }];
          }
          return []; // structural message-link query finds nothing
        },
      }),
    });
    const m = repo.forMessage('cs_abc', 'cm_a');
    expect(m.llmCalls).toBe(1);
    expect(m.totalTokens).toBe(1010);
    expect(m.tokensPerSec).toBe(10);
    expect(prepared.filter(s => s.includes('w.ref = ?')).length).toBe(1);
    const user = repo.forMessage('cs_abc', 'cm_u');
    expect(user.llmCalls).toBe(0);
  });
});

describe('inherited branch usage', () => {
  it('a branch child adds inherited steps/tokens/cache but keeps its copied turn count', () => {
    const parent = aggregateSessionCache('cs_parent', [
      { ...row({ prompt: 1000, cache_read: 900 }), output: 100, duration_ms: 500 } as never,
      { ...row({ prompt: 3000, cache_read: 1000 }), output: 200, duration_ms: 500 } as never,
    ], 2);
    const snap = snapshotInheritedUsage(parent);
    const own = aggregateSessionCache('cs_child', [
      { ...row({ prompt: 4000, cache_read: 1000 }), output: 300, duration_ms: 1000 } as never,
    ], 3);
    const merged = mergeInheritedUsage(own, snap);
    expect(merged.llmCalls).toBe(3);
    expect(merged.stepCount).toBe(3);
    expect(merged.turnCount).toBe(3); // child messages already count copied users
    expect(merged.outputTokens).toBe(600);
    expect(merged.totalTokens).toBe(4000 + 4000 + 600);
    expect(merged.cacheHitRate).toBeCloseTo((900 + 1000 + 1000) / 8000);
    expect(merged.durationMs).toBe(2000);
    expect(merged.tokensPerSec).toBeCloseTo(300);
  });

  it('keeps the child latest-turn TPS instead of re-averaging it over inherited totals', () => {
    const parent = aggregateSessionCache('cs_parent', [
      { ...row(), output: 1_000, duration_ms: 1_000, work_unit_ref: 'session:cs_parent:r1' } as never,
    ]);
    const snap = snapshotInheritedUsage(parent);
    expect(snap.tokensPerSec).toBe(1_000);

    const own = aggregateSessionCache('cs_child', [
      { ...row(), output: 100, duration_ms: 200, work_unit_ref: 'session:cs_child:r1' } as never,
    ]);
    const merged = mergeInheritedUsage(own, snap);
    expect(merged.tokensPerSec).toBe(500); // not (1000+100)/(1.2s) = 917

    const untouched = mergeInheritedUsage(aggregateSessionCache('cs_child', []), snap);
    expect(untouched.tokensPerSec).toBe(1_000);
  });

  it('parses only a valid inheritedUsage snapshot', () => {
    expect(inheritedUsageOf(null)).toBeNull();
    expect(inheritedUsageOf({})).toBeNull();
    expect(inheritedUsageOf({ inheritedUsage: { llmCalls: 0 } })).toBeNull();
    const s = inheritedUsageOf({ inheritedUsage: { llmCalls: 2, outputTokens: 10 } });
    expect(s?.llmCalls).toBe(2);
    expect(s?.outputTokens).toBe(10);
    expect(s?.tokensPerSec).toBeUndefined();
  });
});
