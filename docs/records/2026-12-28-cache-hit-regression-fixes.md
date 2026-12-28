# 2026-12-28 · 群聊唤醒后缓存命中率跌到 92.66% 的回归修复

## 现场

2026-12-28 12:00–13:00（04:00–05:00Z）全部 347 次 LLM 调用：37,092,050 prompt
tokens，34,370,097 cacheRead，命中率 92.66%。其中 6 个群聊 session 87 次调用，
命中率 85.46%，贡献 1,989,504 / 2,721,953 = **73.1% 的未命中**；非群聊 96.87%。

根因不是“群聊消息把缓存弄乱”这一句，而是四个可复现的路径：

1. **8 天 idle 后群聊把 6 个 session 同时唤醒**：它们上次调用在 12-20，首请求都
   `previousRequest:false`，6 次首请求 miss 合计 1,277,146（总 miss 的 46.9%）。
   这 mainly 是冷启动，不可能完全避免。
2. **100 → context-derived block 的 epoch 迁移**：b03（315条，旧 epoch 3→新 0）、
   467（476，4→0）、22b9（681，6→1）在新 block 下被误判为进入新 epoch，
   `rewriteAllowed` 打开，第一次请求追加了 `[State checkpoint]`，下一请求把新旧
   checkpoint 合并到后一个位置 → `firstDiffIndex` 分别 245/370/540，共享前缀
   80.7%/77.5%/80.9%，共 250,679 miss。1909 另因 route window 1M→262k 自动
   compaction（781→111）后 checkpoint 折叠，43,040 miss。
3. **reasoning elision 没有水位门槛**：467 在 messageCount 490 跨 488 boundary 时
   prompt 只有 283k/1M（27%），仍清掉 154 条旧 reasoning（224,044 chars），
   下一请求 miss 306,228。2% band share 只证明“省得够多”，不证明“现在需要省”。
4. **ensureTurnCompleted continuation 换掉整段 system prompt**：b56 在 12:35 没有
   `end_turn`，continuation 用 75-token 的 “You are continuing…” system prompt
   取代 13,687-token 正常 system prompt，`envelopeFingerprint` 两次翻转
   2699ddb4→b3b3e05f→2699ddb4，产生 68,461 miss；这 2 条 continuation 的 LLM
   log `sessionId`/`agentId` 还是 null（4 条 untagged 共 97,334 miss，另 2 条是
   review 相同路径）。

## 修复

- `history-window.ts` 新增 `historyRewriteAllowed(previous, messageCount, block)`：
  - 旧 gate state 是 `{epoch, block, messageCount}`（`SessionContextSnapshot` 新增
    `lastRewriteBlock` / `lastRewriteMessageCount`），不再单比 epoch 序号；
  - block 变了（或 legacy snapshot 没 block）**不解锁**，只是一次 re-baseline；
  - message count 变小仍按 compaction 开新 block；同 block 跨 boundary 才解锁；
  - 每次决策后都写回当前 state（即使本次不允许），所以 block 迁移是一次性
    re-baseline，不会反复解锁。旧 snapshot 缺 block 时保守跳过本次 rewrite，
    不把未知当 crossing。
- checkpoint 追加后立即再 `collapseStateCheckpoints` 一次：本请求已经发出最终
  合并后的单 checkpoint，下一次请求不再因旧 checkpoint 被丢而 `firstDiffIndex`
  命中。否则“写入新 checkpoint”后的下一请求总是再破一次前缀。
- reasoning elision 与 stale tool-result elision 共用同一个
  `elideAllowed = reportedInputTokens >= resolveCompactionPolicy(...).thresholdTokens`；
  `reportedInputTokens` 的读取/校验块提前到 reasoning 之前；无 reading 时不
  凭估计冒险做破坏性清理。2% band share 保留。
- `ContextEngine.getLastRequestEnvelope(sessionId)` 返回上一请求的 systemPrompt、
  systemCacheSegments、toolDefinitions、volatileState、summary/slots 段；
  `ensureTurnCompleted` 的 continuation 复用这一整份 envelope，把“继续收尾”的
  instruction 仍留在已追加的 user message，而不是替换 system prompt；同时给
  continuation 的 `llmChat` 请求加 `metadata: getLLMMetadata(sessionId)` 与
  `systemCacheSegments`，补齐归因。`CompactionSummarizerFrame` 顺带存
  `slotsSegment` 供同一复用。

## 不做/需要产品确认

- 群聊“无 @ 的 agent 群消息投给全体 peer”是现有产品语义（群聊 prompt 同时有
  “open message” 和 “WITHOUT @ 不 notify” 的表述），这次不改投递范围；
  若确认要按 @/owner 精确投递，需要另立契约。
- 8 天 idle 的 1.277M 冷启动 miss 无法通过改 prefix 避免；可以通过 warm cache
  或冷启动提前清理优化，但需要缓存 TTL/空闲时长的事实来源。

## 测试

- `packages/core/test/history-window.test.ts`：block migration 不触发、真实
  boundary 触发、compaction shrink 触发、legacy snapshot 保守、无状态首次允许。
- `packages/core/test/cache-rewrite-migration.test.ts`：旧 100-grid snapshot 在
  488-grid 下不 append checkpoint 且 re-baseline；真实 shrink 仍允许；checkpoint
  追加后同一请求已折叠、下次 `firstDiffIndex` 为 null。
- `packages/core/test/reasoning-elision.test.ts`：低于 pressure threshold 不清
  reasoning；高于 threshold 的旧断言继续通过。
- `packages/core/test/agent-extended.test.ts`：ensureTurnCompleted 保留上一
  system prompt 并带上 agentId/sessionId metadata。
- 全量 core：364 files / 4236 passed / 14 skipped；`pnpm run typecheck` 通过。
