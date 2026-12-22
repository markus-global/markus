# Tool-loop detector false positive: distinct `file_edit` hunks (2026-12-21)

Session `cs_304bd45381ec4631` (Markus 界面与客户端工程师, qwen4-local) ended four
times in a row with no reply. Runtime log:

```
15:07:21.987 WARN [agent] Stream loop detector: critical pattern — force-breaking tool loop {"pattern":"noProgress"}
15:09:31.788 ... noProgress
15:10:34.509 ... noProgress
15:11:29.414 ... noProgress
```

Each was followed by `Abnormal completion for user interaction — marking dropped
without retry ... reason: "empty reply from LLM-invoking item"`. The direct reason
the user saw “没完成就快速结束” is the force-break: it exits the stream tool loop
before the model can produce a visible reply. (An earlier `13:11:26` event was
the same pattern.)

## Why it fired (it was not a loop)

The detector's `detectNoProgress` counted recent calls with the same tool NAME and
same RESULT hash, ignoring arguments. Successful `file_edit` calls all return the
same 122-char envelope:

```
{"status":"success","path":".../SearchModal.tsx","replacements":1}
```

The 10 `file_edit` calls in the 30-call window before 15:07 had **different
`old_string`/`new_string` arguments** (different hunks) but the same result hash
`914f2a119d…`. At 15:07 the window count hit criticalThreshold=10. It was not a
loop; it was a normal multi-hunk edit. This was already documented as F6 in
`docs/records/agent-platform-friction-2026-10.md` (same exact false positive)
and had never been fixed.

The detector instance is `private loopDetector = new ToolLoopDetector()` on the
Agent and was never reset between turns. After the first critical the window
stayed at 10; each user “继续” only added 3→2→2 new file_edit results and
immediately re-tripped: window counts were **10 (15:07) → 13 (15:09) → 15
(15:10) → 17 (15:11)** — the “always” part.

## Fix

- `packages/core/src/tool-loop-detector.ts`: `ToolCallRecord` now records
  `resultIsFailure` (JSON `status:error` / success:false / exitCode!=0 / error,
  or leading `Error:` text). `detectNoProgress` counts a name+result match with
  *different arguments* only when the result is a failure. Successful generic
  acknowledgements (distinct file_edit hunks) are not no-progress; same-argument
  repeats are still caught by `genericRepeat`.
- `packages/core/src/agent.ts`: call `loopDetector.reset()` at the start of
  both `handleMessage` and `handleMessageStream` (per-turn state, like
  endTurnRequested). One turn's history can no longer poison the next turn.
- Tests: 17 distinct file_edit success envelopes are not flagged; the existing
  identical-failure-different-args noProgress test still passes; agent-coverage
  checks the per-turn history reset (12 records → 0 after a new turn).
