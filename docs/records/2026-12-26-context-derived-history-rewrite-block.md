# 2026-12-26 · 历史改写 block 从固定 100 条改为按上下文预算推导

## 问题

`SESSION_REQUEST_HISTORY_BLOCK = 100` 原来同时充当：

- `historyRewriteEpoch` 的块大小（决定何时允许 durable state checkpoint / full cleanup）
- reasoning elision 的 boundary
- stale tool-result elision 的 blockStart

它是**消息条数**，与模型窗口、消息大小无关：100 条消息可能是 2k tokens，也可
能是 80k tokens；262k 和 1M 窗口用同一个网格不合理。`REASONING_ELISION_MIN_BAND_SHARE`
的 2% 只决定“这个 block 值不值得跨”，不决定网格大小。

## 改动

新增 `packages/core/src/rewrite-block.ts`：

```
resolveHistoryRewriteBlock(contextWindow, outputReserve):
  thresholdTokens = resolveCompactionPolicy(contextWindow, outputReserve).thresholdTokens
  scaled = round(100 * thresholdTokens / 163_840)
  return clamp(scaled, 100, 1_000)
```

163,840 是 262,144 window + 32,768 output reserve 下的 pressure threshold
（`resolveCompactionPolicy`）；即在默认 262k route 上结果仍是 100，保持原校准。
例：1M window / 32k reserve → 488；128k → 100（下限）；10M → 1000（上限）。

**为什么不按“最近 provider 读数 / 消息数”的 token 密度**：那个值随历史增长
而连续变化，会令 block 在 session 中途滑动，boundary 又要每轮漂移；block 是
所有历史改写共用的 quantization，必须整段 session 稳定。因此只用稳定的模型
预算（contextWindow + outputReserve）；上下文/模型切换本来就会令 envelope 变化
并清 cache，那里重新计算 block 不会增加额外损失。

`context-engine` 现在把这个 `rewriteBlock` 同时传给：

- `historyRewriteEpoch(messages.length, rewriteBlock)`
- `reasoningElisionBoundary(messages.length, rewriteBlock)` 及 band 回退步长
- tool-result elision 的 `blockStart = rewriteEpoch * block`

2% 的 reasoning band 收益门槛保持不变。

## 测试

- 新增 `packages/core/test/history-rewrite-block.test.ts`：
  262k/32k → 100；1M/32k → 488；小窗口下限 100；超大窗口上限 1000。
- 旧的 reasoning/checkpoint 测试原来以 100 消息网格铺历史；已改为按
  `resolveHistoryRewriteBlock` 铺 block（reasoning 测试钉在 262k/32k 校准点）。
- core 全跑：358 files / 4190 passed / 14 skipped；typecheck 通过。
