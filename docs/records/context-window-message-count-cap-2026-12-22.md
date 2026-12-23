# Message-count compaction ceiling must follow the model window (2026-12-22)

## Evidence

Session `cs_126bad976fca40a2`, latest turn r124 (v0.12.8):

- 23 LLM calls, prompt 1,769,033, cacheRead 1,746,560 → 98.73% cache hit.
- 13:06:47 UTC, `messages.length=1001` crossed the flat
  `SESSION_MESSAGE_CAP=1000` and triggered
  `Auto-compacting ... reason:"message-count" messageCount:1001 keepLast:40`
  (`Session compacted flushedCount:961 remaining:40`).
- The window was **1,000,000 tokens** and the reported prompt was only
  171,720 = **17.6%**; the token threshold is 800,000. There was no token
  pressure. The 1000-message cap alone caused it.
- The next call (13:07:52) was cache-cold: prompt 38,377, cacheRead 26,368
  → 68.71%. That one call is 12,009 of the turn's 22,473 missing tokens
  (53.4%). Without it the other 22 calls are 99.395%.

The count backstop must scale: with a 1M window and ~171.7 tokens/message the
800,000-token threshold corresponds to ~4,658 messages, not 1,000. On a 262k
window the 163,840-token threshold corresponds to ~954 messages. A flat cap is
too early for big windows and too late for small ones.

## Fix

- New pure `deriveMessageCountCap(thresholdTokens, reading, fallback)` in
  `packages/core/src/compaction-policy.ts`:
  `floor(thresholdTokens / (reportedTokens / reportedMessageCount))`.
- `MemoryStore.checkAndCompact` now computes the count ceiling from
  `resolveCompactionPolicy(window, outputReserve).thresholdTokens` and the last
  provider reading (`tokens`, `messageCount`). No model-name switch / new magic
  number. `SESSION_MESSAGE_CAP` (1000, from `SESSION_STORAGE_COMPACT_TRIGGER`)
  remains only as the pre-reading fallback. The result is floored at
  `2 * DEFAULT_COMPACT_KEEP_LAST` so count compaction still leaves a valid tail.
- Log `cap` is now the derived ceiling.
- Tests: `deriveMessageCountCap` scaling/fallback; a 1M session at 1001 messages
  / 171,720 tokens no longer compacts, and compacts at the derived 4,658→4,659
  boundary. Existing no-reading fallback (1001 → compact) stays green.
