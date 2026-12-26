# `markus tool` CLI gateway — before/after measurement (2026-12-26)

- **Date**: 2026-12-26 (Asia/Shanghai)
- **Closes**: PR #600 review verification gap **V2** (`issuecomment-8092064586`) — the claim
  "~82% tool-def token savings + cache-hit gain" was an estimate, now measured.
- **Carrier**: PR #600, branch `feat/agent-tool-cli`. Measured on the tree at
  `commit:0e8a0ce3d` (the docs commit that adds this record is the next commit on the same branch).
- **Data**: this machine's real `~/.markus/llm-logs/2026-12-23..26.jsonl` (one JSON line per
  LLM call) and the real per-session `toolSchemas` snapshots under
  `~/.markus/agents/*/sessions/`. No fixture, no synthetic payload.
- **Cutoff**: llm-log records with `timestamp <= 2026-12-26T13:00:00Z` (21:00 CST).

## TL;DR

| Metric (converse/chat face) | Before — native face (v4, 43 tools) | After — gateway face (v5, 17 tools) | Delta |
|---|---:|---:|---:|
| Tool definitions sent to the model (`tools` array) | 59,204 chars · **14,938** htok | 16,197 chars · **4,050** htok | **−10,888 (−72.9%)** |
| Business Tool Catalog in the stable system prompt | — (`discover_tools` schema, 2,483 htok, was inside the 14,938) | 21,282 chars · **5,323** htok (161 tools) | +5,323 |
| **Net fixed prefix** (tools + catalog) | **14,938** htok | **9,373** htok | **−5,565 (−37.3%)** |
| cacheRead / input (all calls) | 95.60% (4,283 calls) | 96.39% (5,105 calls) | +0.79 pp |
| cacheRead / input (`cs_` chat sessions only) | 97.24% (2,971 calls) | 97.66% (3,409 calls) | +0.42 pp |
| uncached input per call (all) | 4,206 | 3,266 | −22.4% |
| uncached input per call (`cs_` only) | 2,928 | 2,205 | −24.7% |
| input tokens per call (all) | 95,486 | 90,488 | −5.2% |
| input tokens per call (`cs_` only) | 105,949 | 94,076 | −11.2% |
| first call of a session, median input | 31,617 (n=62) | 23,921 (n=40) | −24.3% |

**The headline claim did not reproduce as stated.** The 2026-12-24 research note's "~82%
tool-def token saving" was an estimate assuming 8 native tools (2,676 htok) and no prompt
catalog. Measured: the tool definitions alone fell **72.9%** (14,938 → 4,050 htok), and
after paying for the frozen prompt catalog the **net fixed-prefix saving is 37.3%**
(14,938 → 9,373 htok) per request. Two measured causes account for the gap:

1. The shipped native control plane is **17 tools / 4,050 htok**, not 8 / 2,676 — 7 of them
   are desktop `terminal__*` tools (477 htok) plus the `open_right_panel` /
   `collapse_right_panel` toggles. Without the terminal tools it is 10 tools / 3,594 htok.
2. The frozen `## Business Tool Catalog` block in the STABLE system prompt costs
   **5,323 htok** (161 tools, names + 120-char summaries). The research note had only
   budgeted "a few hundred to 1k tokens" for a CLI usage placeholder; the real catalog is ~5x.

The cache-hit story: aggregate +0.79 pp (barely above noise in a natural experiment), but
the mechanism the feature exists to remove **is gone at event level** — tool-face growth
events from discovery (each of which collapsed the next call's cache hit from 97.0% to
28.0% in the native window) drop from **41 events to 0**. What remains in the gateway era
(scope switches 16↔17, terminal-tool availability 10↔17) does not collapse the cache.

## 1. Method

### 1.1 What is measured

- **toolDefTokens** — the JSON of the frozen `toolSchemas` snapshot for scope
  `["converse","chat",1,1,0,0]` (`session.toolSchemas[scope]`), i.e. exactly the `tools`
  array the model is sent. Before = `toolSchemaVersion 4` (native face, 43 tools);
  after = `toolSchemaVersion 5` (`TOOL_SURFACE_VERSION = 5` in `packages/core/src/agent.ts`,
  CLI-only tool face, 17 tools). Token count = `SmartTokenCounter` heuristic
  (`packages/core/src/token-counter.ts`): `ceil(chars / (4 − 2.5 × cjkRatio))` — the same
  rule the 2026-12-24 research record used, so the numbers are directly comparable.
- **Catalog prompt cost** — the `## Business Tool Catalog` block sliced from the real
  `system` message in a 2026-12-26 llm-log line (`messages[0].content`): from the heading
  up to the next `\n## ` heading (includes its 2-line preamble and the `**group**` headers).
- **cacheRead / input ratio**, **overall token usage** — per-call `inputTokens`,
  `cacheReadTokens`, `outputTokens` as reported by the provider usage and written to
  llm-logs. cacheRead ratio = `cacheReadTokens / inputTokens` (weighted by input tokens).
- **Tool-face change events** — within one session, consecutive calls whose `tools` name set
  differs (previous call `inputTokens >= 1000`, so session-start cold calls are excluded).
  Classified as growth (strict superset) / shrink / swap; the next call's cacheRead ratio is
  the observable effect of the change.

### 1.2 Population and face split

Each llm-log line records the *names* of the `tools` array actually sent. Calls are split by
that payload, not by date:

| face | test | calls (≤ cutoff) |
|---|---|---:|
| `native` (before) | `discover_tools` is among the tool names | 4,283 |
| `gateway` (after) | ≤ 25 tools and `shell_execute` present (the v5 native control plane) | 5,105 |
| `other` | everything else (reflex 7-tool memory face, local-model 100+ tool faces, empty) | excluded |

The switch is visible in the logs at **2026-12-25T03:32Z** (11:32 CST): the last call
containing `discover_tools` is 2026-12-25T03:30:57Z, no call after it does.

### 1.3 Reproduce

The probe is a throwaway script (not committed, per the no-temp-artifacts-in-repo rule); its
full listing is in the Appendix. It reads only the four log files plus session snapshots
touched since 2026-12-22 — do **not** glob `~/.markus/agents/*/sessions/*.json` (there are
~118k files and the scan takes minutes), use the `find -newermt` prefilter the script uses.

```bash
python3 /tmp/measure_gateway_v2.py      # ~15 s, prints every number in this record
```

Environment: macOS, python3.14, no extra packages. The script pins `CUTOFF` so the numbers
stay reproducible while the live logs keep growing.

## 2. Readings

### 2.1 Tool-definition tokens (`toolDefTokens`)

From real `session.toolSchemas` snapshots (heuristic tokens, `JSON.stringify`):

| Snapshot (scope) | ver | tools | chars | htok |
|---|---:|---:|---:|---:|
| `converse/chat` **before** — `cs_d25b0bf931634315` (started 2026-12-23T10:33Z) | 4 | 43 | 59,204 | **14,938** |
| `converse/chat` before, cross-check — `cs_c8847c59d168470e` (2026-12-22) | 3 | 43 | 58,830 | 14,845 |
| `converse/chat` before, 44-tool variant — `cs_d07e3644bf944269` | 4 | 44 | 60,099 | 15,162 |
| `converse/chat` **after** — `cs_52f3c5fca8164ae5` (2026-12-26) | 5 | **17** | 16,197 | **4,050** |
| ↳ of which desktop `terminal__*` (7) | 5 | 7 | 1,907 | 477 |
| ↳ after without `terminal__*` | 5 | 10 | 14,375 | 3,594 |
| `converse/a2a` before — `channel_a2a_…` (2026-12-25) | 3 | 72 | 88,926 | 22,374 |
| `converse/a2a` after — `channel_a2a_task_tsk_d835…` (2026-12-26) | 5 | 16 | 15,987 | 3,997 |

- The research record's 2026-12-24 snapshot (43 tools, 57,486 chars, 14,509 htok) agrees
  within ~3% — the v4 snapshot here is the same face a day older.
- In the before snapshot the second-largest schema was `discover_tools` itself:
  **9,930 chars / 2,483 htok** (top: `session` 1,585, `request_user_input` 1,065,
  `task_create` 1,022, `task_update` 932).
- In the after snapshot the largest entries are `request_user_input` 1,065,
  `generate_image` 626, `notify_user` 495, `schedule_wakeup` 343, `shell_execute` 326,
  `set_heartbeat_interval` 199, `view_image` 192, `open_right_panel` 173.

### 2.2 Business Tool Catalog prompt cost

From the real system message of `2026-12-26T04:49:09Z` (17-tool chat session):

| Item | chars | htok |
|---|---:|---:|
| Whole system message | 51,874 | 13,687 |
| `## Business Tool Catalog` block | 21,282 | **5,323** |
| — share of the system message | 41% | 39% |

- **161 tool entries**, 11 groups (`Other`, `Subagents & Platform`, `Files & Search`,
  `Background & Processes`, `Browser & Web`, `Memory & Knowledge`, `Feishu & Lark`,
  `Media Generation`, `LLM & Models`, `Markus Hub`, `Tasks & Governance`).
- Each line is `- \`name\` — summary` with the summary capped at **120 chars** (105 of 161
  entries sit at the cap; average 105).
- The review's pre-measurement estimate was "152 tools, ~32k chars at the 240-char list cap →
  ~5–6k heuristic tokens at the 120-char prompt cap". Measured: 161 tools, 21,282 chars,
  5,323 htok. The estimate held.
- Not counted: the old prompt's `**Deferred tools — when to discover**` + `**Skills**`
  paragraphs (~818 chars / 205 htok) disappeared, and the new `markus tool` usage lines —
  they roughly cancel; both are left out of the net figure below.

### 2.3 Net fixed-prefix cost per request (converse/chat face)

| | before | after | delta |
|---|---:|---:|---:|
| `tools` array | 14,938 | 4,050 | −10,888 (−72.9%) |
| prompt catalog | — | 5,323 | +5,323 |
| **total** | **14,938** | **9,373** | **−5,565 (−37.3%)** |

Without the desktop-only terminal tools the after total is 3,594 + 5,323 = 8,917 htok
(−6,021, −40.3%).

**Why not 82%**: the estimate kept only 8 native tools (2,676 htok) and assumed discovery
stays a CLI-side lookup (no prompt catalog). The shipped design (D2 freeze decision) puts a
frozen catalog in the STABLE tier so the prefix stays byte-stable, which costs 5,323 htok —
the largest remaining fixed cost in the after state. If a later change moves the catalog to
CLI-only (`markus tool list`) the net can approach −73%; that is a design choice, not a bug.

### 2.4 Cache-hit ratio (`cacheRead / input`), real sessions

| Population | face | calls | input tokens | cacheRead% | input/call | uncached/call | output/call |
|---|---|---:|---:|---:|---:|---:|---:|
| all | native | 4,283 | 408,967,705 | 95.60% | 95,486 | 4,206 | 343 |
| all | gateway | 5,105 | 461,941,871 | 96.39% | 90,488 | 3,266 | 362 |
| `cs_` (chat) only | native | 2,971 | 314,774,993 | 97.24% | 105,949 | 2,928 | 399 |
| `cs_` (chat) only | gateway | 3,409 | 320,707,502 | 97.66% | 94,076 | 2,205 | 369 |

- First call of a session (cold prefix): native n=62, median 31,617 input (mean 44,641);
  gateway n=40, median 23,921 (mean 23,616) → median −24.3%.
- Per-day view (all faces, for context — the mix differs by day, so read the face split
  above as the headline): 12-23 native 96.41% hit; 12-24 native 93.72%; 12-25 gateway
  94.51%; 12-26 gateway 97.60%.

### 2.5 Tool-face change events — the cache-busting mechanism

Same session, consecutive calls, previous call `inputTokens >= 1000`:

| Event | face | n | avg Δtools | prev hit | next hit | next uncached/call |
|---|---|---:|---:|---:|---:|---:|
| **growth** (superset — discovery) | native | **41** | +5.0 | 97.0% | **28.0%** | 70,936 |
| shrink | native | 17 | — | 91.4% | 44.4% | 49,067 |
| swap | native | 1 | +47 | 99.7% | 23.6% | 73,081 |
| growth (`terminal__*` availability 10→17) | gateway | 37 | +7.0 | 96.5% | 97.1% | 1,620 |
| shrink (`terminal__*` disappears) | gateway | 37 | — | 97.1% | 82.4% | 14,316 |
| swap (16↔17 scope toggle) | gateway | 209 | +1.8 | 90.1% | 86.9% | 11,918 |

- Native growth events are `discover_tools` activations adding business-tool schemas; each
  one drops the very next call's cache hit to 28% on average.
- Gateway-era growth events are **all 37** `terminal__*` availability toggles; the 209 swaps
  are 199 × the `end_turn` ↔ `open_right_panel`/`collapse_right_panel` scope toggle inside a
  shared session (plus 1 boundary call where a native-face and a gateway-face call straddle
  the switch). **Discovery-driven tool growth in the gateway era: 0 events.**
- Observed side effect in this sample: the remaining scope-owned changes don't collapse the
  cache (growth 96.5% → 97.1%; swap 90.1% → 86.9%; shrink 97.1% → 82.4%).

### 2.6 Overall token usage

- Per call (all faces): input 95,486 → 90,488 (−5.2%), uncached 4,206 → 3,266 (−22.4%),
  output 343 → 362 (+5.5%).
- Per call (`cs_` only): input 105,949 → 94,076 (−11.2%), uncached 2,928 → 2,205 (−24.7%),
  output 399 → 369 (−7.5%).
- Totals are volume, not per-call cost: native 408.97M input over 4,283 calls, gateway
  461.94M input over 5,105 calls.
- The fixed-prefix contraction (~5.6k htok/request, §2.3) is the part attributable to the
  change; the rest of the per-call delta mixes session/task composition and is reported for
  completeness, not as a causal claim.

## 3. Conclusion

1. **Tool-definition tokens — the claim is real but smaller than the "82%" estimate.**
   The native face's 43-tool schema array (14,938 htok) is now a 17-tool control plane
   (4,050 htok): **−72.9%**. The shipped design also pays **5,323 htok** for the frozen
   `## Business Tool Catalog` in the STABLE prompt tier, so the **net fixed-prefix saving
   is 37.3%** (14,938 → 9,373 htok per request). Quote these two numbers, not 82%.
2. **Cache-hit gain is small in aggregate but the failure mode is gone.**
   Weighted cacheRead/input: 95.60% → 96.39% (+0.79 pp; chat-only 97.24% → 97.66%, +0.42 pp).
   That is close to noise in a four-day natural experiment — consistent with the research
   note's own estimate ("only ~0.9 pp today"). What is decisive is the event view: native
   discovery-driven tool growth happened 41 times and each time cut the next call's cache hit
   from 97.0% to 28.0%; in the gateway window that event class is **0**, and the remaining
   scope-owned tool-face changes (16↔17 scope toggle, `terminal__*` availability) do not
   collapse the cache.
3. **Overall token usage moves in the same direction.** Uncached input per call −22.4%
   (all) / −24.7% (chat only); input per call −5.2% / −11.2%; cold-start median −24.3%.
   The mix-independent part is the ~5.6k htok/request fixed-prefix contraction.
4. **What is left on the table**: after the change the prompt catalog (5,323 htok) is the
   single largest fixed prefix item — bigger than the whole tool array (4,050 htok). Moving
   the catalog to CLI-only lookup or shortening its summaries is the next lever (each 1k htok
   saved is ~10% of the after-state fixed prefix).

## 4. Threats to validity

1. **Natural experiment, not a controlled A/B.** The before/after windows differ in session
   and task mix, agent roster, model mix (deepseek-v4-flash / local qwen4-35b) and time of
   day. The fixed-prefix numbers (§2.1–2.3) and the per-change event analysis (§2.5) do not
   depend on the mix; the per-call averages (§2.4, §2.6) do — they are observed deltas, not
   a causal proof.
2. **Heuristic token count**, not provider tokenization: `SmartTokenCounter` heuristic
   (`ceil(chars / (4 − 2.5·cjkRatio))`), the same rule as the 2026-12-24 research record.
   Comparable with the estimate; not a billing number.
3. **`cacheReadTokens` is provider-reported.** The collapse after tool growth is observed in
   the logs, not derived; providers may differ (two providers were in this sample).
4. **12-26 logs include the branch's later commits** (sliding TTL, LRU, loop guard, activity,
   CLI timeout). None of them changes the `tools` array or the system prompt bytes.
5. **One workstation, four days** (12-23..12-26), 9,388 classified calls. Not a global
   statistic; treat it as the best available real-session evidence.
6. The catalog cost was measured on one 17-tool session whose agent had 161 gateway tools
   registered; a lighter agent will have a smaller catalog (the count scales with the agent's
   registry, while the before-state `tools` array also scaled with the agent's tool face).

## Appendix — measurement script (not committed; paste into `/tmp/measure_gateway_v2.py`)

```python
#!/usr/bin/env python3
"""V2 before/after measurement for the `markus tool` CLI gateway (PR #600).

Reads:
  - ~/.markus/llm-logs/2026-12-23..26.jsonl  (one LLM call per line)
  - ~/.markus/agents/*/sessions/*.json        (frozen `toolSchemas` snapshots)

Heuristic token count = SmartTokenCounter heuristic (packages/core/src/token-counter.ts):
  ceil(len(text) / (4 - 2.5 * cjkRatio)), cjkRatio = CJK chars / chars.
"""
import collections
import json
import math
import os
import re

CJK = re.compile(r'[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef\u2e80-\u2eff\u3100-\u312f\u31a0-\u31bf\ufe30-\ufe4f]')
DAYS = ["2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26"]
CUTOFF = "2026-12-26T13:00:00Z"
LOGS = os.path.expanduser("~/.markus/llm-logs")
AGENTS = os.path.expanduser("~/.markus/agents")


def htok(s):
    ratio = len(CJK.findall(s)) / len(s) if s else 0
    return math.ceil(len(s) / (4 - ratio * 2.5))


def face(d):
    names = {t.get("name") for t in (d.get("tools") or [])}
    if "discover_tools" in names:
        return "native"
    if len(names) <= 25 and "shell_execute" in names:
        return "gateway"
    return "other"


def load_logs():
    out = []
    for day in DAYS:
        with open(os.path.join(LOGS, day + ".jsonl")) as f:
            for line in f:
                try:
                    rec = json.loads(line)
                    if (rec.get("timestamp") or "") <= CUTOFF:
                        out.append(rec)
                except Exception:
                    pass
    return out


def _candidates():
    # ~118k session files exist; scan only the ones touched since 2026-12-22.
    import subprocess
    out = subprocess.run(
        ["find", AGENTS, "-maxdepth", "3", "-name", "*.json", "-path", "*sessions*", "-newermt", "2026-12-22"],
        capture_output=True, text=True,
    )
    return [p for p in out.stdout.splitlines() if p.endswith(".json")]


def section_snapshots():
    rows = []
    for f in _candidates():
        try:
            if os.path.getsize(f) > 20_000_000:
                continue
            d = json.load(open(f))
        except Exception:
            continue
        for scope, tools in (d.get("toolSchemas") or {}).items():
            if "converse" in scope and ("chat" in scope or "a2a" in scope):
                rows.append((d.get("toolSchemaVersion"), scope, len(tools),
                             htok(json.dumps(tools, ensure_ascii=False)), f))
    return rows


def main():
    ds = load_logs()
    snaps = collections.defaultdict(list)
    for ver, scope, n, tok, f in section_snapshots():
        snaps[(ver, scope, n)].append((os.path.getmtime(f), f, tok))
    print("== snapshots toolSchemas ==")
    for key in sorted(snaps, key=lambda k: (str(k[0]), k[1], k[2])):
        v = max(snaps[key])
        if key[2] in (16, 17, 43, 44, 72):
            print(f"  ver={key[0]} scope={key[1]} tools={key[2]} htok={v[2]} file={os.path.basename(v[1])}")

    with open(os.path.join(LOGS, "2026-12-26.jsonl")) as f:
        for line in f:
            d = json.loads(line)
            if len(d.get("tools") or []) != 17:
                continue
            sysmsg = next((m for m in d.get("messages", []) if m.get("role") == "system"), None)
            c = (sysmsg or {}).get("content", "")
            i = c.find("## Business Tool Catalog")
            if i < 0:
                continue
            j = c.find("\n## ", i + 5)
            block = c[i:j] if j > 0 else c[i:]
            entries = [l for l in block.split("\n") if l.startswith("- `")]
            print(f"catalog: systemChars={len(c)} htok={htok(c)} blockChars={len(block)} "
                  f"blockHtok={htok(block)} entries={len(entries)}")
            break

    byface = collections.defaultdict(lambda: [0, 0, 0, 0])
    byface_cs = collections.defaultdict(lambda: [0, 0, 0, 0])
    for d in ds:
        f = face(d)
        for agg, ok in ((byface, True), (byface_cs, (d.get("sessionId") or "").startswith("cs_"))):
            if not ok:
                continue
            a = agg[f]
            a[0] += 1; a[1] += d.get("inputTokens") or 0
            a[2] += d.get("cacheReadTokens") or 0; a[3] += d.get("outputTokens") or 0
    for label, agg in (("all", byface), ("cs", byface_cs)):
        for f in ("native", "gateway"):
            a = agg[f]
            print(f"  [{label}] {f}: calls={a[0]} input={a[1]} hit={100*a[2]/a[1]:.2f}% "
                  f"input/call={a[1]//a[0]} uncached/call={(a[1]-a[2])//a[0]} out/call={a[3]//a[0]}")

    by_sess = collections.defaultdict(list)
    for d in ds:
        by_sess[d.get("sessionId")].append(d)
    stats = collections.defaultdict(lambda: dict(n=0, prev_hit=0.0, next_hit=0.0, next_unc=0, added=0))
    for sid, calls in by_sess.items():
        if not sid:
            continue
        calls.sort(key=lambda x: x.get("timestamp") or "")
        for k in range(1, len(calls)):
            a, b = calls[k - 1], calls[k]
            if (a.get("inputTokens") or 0) < 1000:
                continue
            f = face(b)
            if f not in ("native", "gateway"):
                continue
            na = {t.get("name") for t in (a.get("tools") or [])}
            nb = {t.get("name") for t in (b.get("tools") or [])}
            if na == nb:
                continue
            kind = "growth" if nb > na else ("shrink" if na > nb else "swap")
            s = stats[f + "_" + kind]
            s["n"] += 1
            s["prev_hit"] += (a.get("cacheReadTokens") or 0) / max(a.get("inputTokens") or 1, 1)
            s["next_hit"] += (b.get("cacheReadTokens") or 0) / max(b.get("inputTokens") or 1, 1)
            s["next_unc"] += (b.get("inputTokens") or 0) - (b.get("cacheReadTokens") or 0)
            s["added"] += len(nb - na)
    for k in sorted(stats):
        s = stats[k]; n = s["n"]
        print(f"  {k:16s} n={n:3d} avgDelta={s['added']/n:4.1f} "
              f"prevHit={100*s['prev_hit']/n:5.1f}% nextHit={100*s['next_hit']/n:5.1f}% nextUnc={s['next_unc']//n}")

    first = collections.defaultdict(list)
    for sid, calls in by_sess.items():
        if not sid:
            continue
        calls.sort(key=lambda x: x.get("timestamp") or "")
        c = calls[0]
        if (c.get("inputTokens") or 0) > 0 and c.get("tools"):
            first[face(c)].append(c)
    for f in ("native", "gateway"):
        cs = first[f]
        inp = sorted(c.get("inputTokens") for c in cs)
        print(f"  first-call {f}: n={len(cs)} median={inp[len(inp)//2]} mean={sum(inp)//len(inp)}")


if __name__ == "__main__":
    main()
```

