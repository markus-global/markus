# Compaction stuck on a dangling old toolCall (2026-12-21)

Session `cs_304bd45381ec4631` (qwen4-local, later switched to deepseek-v4-flash).
From 15:45:48 to 15:53 runtime log shows ~178
`[memory-store] Auto-compacting session by safety threshold` attempts and **zero**
`[memory-store] Session compacted` commits.

The last successful compaction was 15:06:13: 488 messages → 146
(flushedCount 342), context estimate 29.1% (66,774 tokens). It then climbed
back to 77.8% (178,382 estimated tokens / 262,144 window) by 15:43:42.
(15:47:55 the agent config switched to deepseek-v4-flash with a 1M window, so
the percentage read ~20% afterwards — that is a window change, not compaction.)

## Why compaction was a silent no-op

Stored session `messages[0]` is:

```
assistant { toolCalls: [{ id: "call_f79091c8", name: "chrome-devtools__close_page",
                          arguments: { pageId: 1 } }] }
```

There is no tool message with `toolCallId: "call_f79091c8"` anywhere (267
assistant toolCalls vs 266 tool results). The context request path's
sanitizeMessageSequence drops this incomplete block in its *view* (after the
15:06 compaction the view had 117 messages vs 146 stored), so the model never
saw the orphan; it remained in the stored transcript.

`selectBalancedCutoff()` decided whether a cut was usable by testing whether the
**prefix** from index 0 was balanced. Once messages[0] is an unanswered
assistant toolCall, every prefix after it is unbalanced, so every candidate cut
returns 0. `compactSession()` then returns `flushedCount: 0` before its
`Session compacted` log (early return on empty safeCut). This persisted for all
later attempts; message count crossed the 1000 cap (1069+ → reason
"message-count", keepLast 40) and every append kept trying.

The `session` tool also misreported this no-op. `doCompact` maps any
`flushedCount === 0` to `skipped: true, reason: "within_keep_last"` without
checking `remaining <= keep_last`. At 15:45:48 it returned `remaining: 931`,
`keep_last: 40`, and still said `within_keep_last`. That is why the agent
thought compaction had nothing to do.

Evidence (runtime log):
- 15:45:48 `Auto-compacting ... messageCount:931 keepLast:303 reportedTokens:229996`
- no `Session compacted` line afterwards, repeatedly until 15:53; context
  estimate continues to climb rather than dropping.
- 15:45:48 session tool result: `{"status":"ok","flushedCount":0,"remaining":931,
  "skipped":true,"reason":"within_keep_last"}`.
- messages: n=1159 at 15:53; messages[0] has one toolCall with no result.

## Fix

- `compaction-policy.ts selectBalancedCutoff`: evaluate the **suffix** from the
  cut (computed scanning backwards) instead of the prefix from index 0. A
  malformed old prefix can no longer block every later boundary. Existing
  backwards-snap behavior for normal tool groups is preserved.
  Replay on the stored session: `selectBalancedCutoff(messages, n-40) === n-40`
  (was 0).
- `tools/session.ts doCompact`: only say `within_keep_last` when
  `remaining <= keep_last`; otherwise return
  `skipped:true, reason:"no_balanced_cut"` with an explicit "NOT a
  within_keep_last no-op / no context was freed" note.
- Tests: malformed-prefix suffix selection regression in
  `compaction-policy.test.ts`; `no_balanced_cut` response regression in
  `session-tool.test.ts`.
