import { createLogger } from '@markus/shared';

const log = createLogger('tool-loop-detector');

export interface ToolCallRecord {
  name: string;
  argsHash: string;
  resultHash: string;
  /** Whether the result reports a failure (as opposed to a generic success ack). */
  resultIsFailure: boolean;
  timestamp: number;
}

export interface LoopDetectionConfig {
  enabled: boolean;
  historySize: number;
  warningThreshold: number;
  criticalThreshold: number;
  detectors: {
    genericRepeat: boolean;
    pingPong: boolean;
    noProgress: boolean;
  };
}

export interface LoopDetectionResult {
  detected: boolean;
  severity: 'none' | 'warning' | 'critical';
  pattern: string;
  message: string;
}

const DEFAULT_CONFIG: LoopDetectionConfig = {
  enabled: true,
  historySize: 30,
  warningThreshold: 5,
  criticalThreshold: 10,
  detectors: {
    genericRepeat: true,
    pingPong: true,
    noProgress: true,
  },
};

function hashString(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const chr = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + chr;
    hash |= 0;
  }
  return hash.toString(36);
}

/**
 * Whether a tool result reports an error. "Identical result" is only a strong
 * no-progress signal for failure output (a failing command retried with a
 * different argument spelling). For successful results, identical acknowledgements
 * are normal: e.g. 10 different `file_edit` hunks all return
 * `{"status":"success","path":…,"replacements":1}`, and counting those threw
 * away four complete turns on 2026-12-21 (10→13→15→17 edits).
 */
function resultLooksLikeFailure(result: string): boolean {
  const t = result.trim();
  if (/^(?:error\b|\[error\])/i.test(t)) return true;
  if (!t.startsWith('{')) return false;
  try {
    const o = JSON.parse(t) as Record<string, unknown>;
    if (o['status'] === 'error' || o['success'] === false || o['isError'] === true) return true;
    if (typeof o['exitCode'] === 'number' && o['exitCode'] !== 0) return true;
    if (typeof o['error'] === 'string' && o['error'].trim().length > 0) return true;
  } catch { /* non-JSON output was handled above */ }
  return false;
}

/**
 * Canonicalise arguments before hashing.
 *
 * The 2026-12-19 spin evaded the detector by changing only whitespace of the
 * same polling command (`{name,status}` vs `{name, status}`, line-range / tail
 * variants). The exact-string hash treated those as different actions, so the
 * detector reported 3 mild warnings in 786 calls while the agent repeated
 * `git status` 465 times. Whitespace is never semantic in these tool args.
 */
function normaliseArgValue(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim();
  if (Array.isArray(value)) return value.map(normaliseArgValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = normaliseArgValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/**
 * Detects repetitive tool-call patterns that indicate no-progress loops.
 * Inspired by OpenClaw's loop-detection guardrails.
 *
 * Only flags true no-progress (same args / same results / A↔B ping-pong).
 * Consecutive calls to the same tool with different arguments are allowed —
 * bulk file writes and similar workflows are normal progress.
 */
export class ToolLoopDetector {
  private history: ToolCallRecord[] = [];
  private config: LoopDetectionConfig;

  constructor(config?: Partial<Omit<LoopDetectionConfig, 'detectors'>> & {
    detectors?: Partial<LoopDetectionConfig['detectors']>;
  }) {
    this.config = {
      ...DEFAULT_CONFIG,
      ...config,
      detectors: { ...DEFAULT_CONFIG.detectors, ...config?.detectors },
    };
  }

  record(name: string, args: Record<string, unknown>, result: string): void {
    this.history.push({
      name,
      argsHash: hashString(JSON.stringify(normaliseArgValue(args))),
      resultHash: hashString(result),
      resultIsFailure: resultLooksLikeFailure(result),
      timestamp: Date.now(),
    });

    if (this.history.length > this.config.historySize) {
      this.history = this.history.slice(-this.config.historySize);
    }
  }

  check(): LoopDetectionResult {
    if (!this.config.enabled || this.history.length < 3) {
      return { detected: false, severity: 'none', pattern: '', message: '' };
    }

    // discover_tools is a meta-tool: consecutive calls (any args) burn tokens
    // with no user-visible progress. Fail closed earlier than generic tools.
    {
      const result = this.detectDiscoverToolsSpin();
      if (result.detected) return result;
    }

    if (this.config.detectors.genericRepeat) {
      const result = this.detectGenericRepeat();
      if (result.detected) return result;
    }

    if (this.config.detectors.pingPong) {
      const result = this.detectPingPong();
      if (result.detected) return result;
    }

    if (this.config.detectors.noProgress) {
      const result = this.detectNoProgress();
      if (result.detected) return result;
    }

    return { detected: false, severity: 'none', pattern: '', message: '' };
  }

  /**
   * Consecutive discover_tools calls (regardless of args) → critical at 5.
   * Different name activations still count: the bug class is "schema never
   * refreshes so the model keeps discovering forever".
   */
  private detectDiscoverToolsSpin(): LoopDetectionResult {
    let streak = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      if (this.history[i]!.name === 'discover_tools') streak++;
      else break;
    }
    if (streak >= 5) {
      const msg = `Critical: "discover_tools" called ${streak} times consecutively — tool schemas are not becoming usable; stop and use already-available tools or ask the user`;
      log.warn(msg);
      return { detected: true, severity: 'critical', pattern: 'discoverToolsSpin', message: msg };
    }
    if (streak >= 3) {
      const msg = `Warning: "discover_tools" called ${streak} times consecutively`;
      log.warn(msg);
      return { detected: true, severity: 'warning', pattern: 'discoverToolsSpin', message: msg };
    }
    return noDetection();
  }

  /**
   * Detects: same tool + same (whitespace-normalised) args called repeatedly.
   *
   * Counts occurrences in the whole `historySize` window, not only a strictly
   * consecutive streak: real spin interleaves a `git status` check with a
   * different read and comes back to the same call. A pure streak counter
   * misses exactly that expensive pattern (786 calls, 3 warnings).
   */
  private detectGenericRepeat(): LoopDetectionResult {
    const recent = this.history.slice(-this.config.historySize);
    if (recent.length < 3) return noDetection();

    const last = recent[recent.length - 1]!;
    // Consecutive identical calls (kept for its sharper, local signal).
    let streak = 1;
    for (let i = recent.length - 2; i >= 0; i--) {
      const call = recent[i]!;
      if (call.name === last.name && call.argsHash === last.argsHash) {
        streak++;
      } else {
        break;
      }
    }
    // Same call anywhere in the recent window (catches interleaved spin).
    const sameInWindow = recent.filter(
      (call) => call.name === last.name && call.argsHash === last.argsHash,
    ).length;
    const count = Math.max(streak, sameInWindow);

    if (count >= this.config.criticalThreshold) {
      const msg = `Critical: "${last.name}" called ${count} times with identical arguments within the recent ${recent.length} calls`;
      log.warn(msg);
      return { detected: true, severity: 'critical', pattern: 'genericRepeat', message: msg };
    }

    if (count >= this.config.warningThreshold) {
      const msg = `Warning: "${last.name}" called ${count} times with identical arguments within the recent ${recent.length} calls`;
      log.warn(msg);
      return { detected: true, severity: 'warning', pattern: 'genericRepeat', message: msg };
    }

    return noDetection();
  }

  /**
   * Detects: alternating A→B→A→B pattern.
   * E.g., file_edit → file_read → file_edit → file_read (trying the same fix repeatedly)
   */
  private detectPingPong(): LoopDetectionResult {
    const recent = this.history.slice(-this.config.criticalThreshold * 2);
    if (recent.length < 6) return noDetection();

    // Check for A-B alternation from the end
    const sig = (r: ToolCallRecord) => `${r.name}:${r.argsHash}`;
    const last = sig(recent[recent.length - 1]!);
    const prev = sig(recent[recent.length - 2]!);
    if (last === prev) return noDetection();

    let cycles = 0;
    for (let i = recent.length - 1; i >= 1; i -= 2) {
      if (sig(recent[i]!) === last && sig(recent[i - 1]!) === prev) {
        cycles++;
      } else {
        break;
      }
    }

    if (cycles >= Math.ceil(this.config.criticalThreshold / 2)) {
      const msg = `Critical: ping-pong pattern detected — "${recent[recent.length - 2]!.name}" ↔ "${recent[recent.length - 1]!.name}" for ${cycles} cycles`;
      log.warn(msg);
      return { detected: true, severity: 'critical', pattern: 'pingPong', message: msg };
    }

    if (cycles >= Math.ceil(this.config.warningThreshold / 2)) {
      const msg = `Warning: ping-pong pattern — "${recent[recent.length - 2]!.name}" ↔ "${recent[recent.length - 1]!.name}" for ${cycles} cycles`;
      log.warn(msg);
      return { detected: true, severity: 'warning', pattern: 'pingPong', message: msg };
    }

    return noDetection();
  }

  /**
   * Detects: tool calls producing identical results (no progress).
   * E.g., shell_execute("npm test") returning the same failure 5 times.
   *
   * Again window-based, not streak-only: a poll that alternates with another
   * read is still a poll. In the 2026-12-19 transcript the same `git status`
   * payload occurred 18 times in the last 30 calls while no two were adjacent.
   */
  private detectNoProgress(): LoopDetectionResult {
    const recent = this.history.slice(-this.config.historySize);
    if (recent.length < 3) return noDetection();

    const last = recent[recent.length - 1]!;
    const lastResult = last.resultHash;
    // A result-only match across *different* arguments is only no-progress
    // when it is a failure (same failing output retried with other commands).
    // Successful acknowledgements are generic byte-for-byte ("success",
    // "replacements:1", …); 10 distinct file_edit hunks must NOT be treated as
    // a loop. Same-argument repeats are already caught by genericRepeat above.
    const count = recent.filter((call) =>
      call.name === last.name
      && call.resultHash === lastResult
      && (last.resultIsFailure || call.argsHash === last.argsHash),
    ).length;

    if (count >= this.config.criticalThreshold) {
      const msg = `Critical: "${last.name}" returned identical results ${count} times within the recent ${recent.length} calls — no progress`;
      log.warn(msg);
      return { detected: true, severity: 'critical', pattern: 'noProgress', message: msg };
    }

    if (count >= this.config.warningThreshold) {
      const msg = `Warning: "${last.name}" returned identical results ${count} times within the recent ${recent.length} calls`;
      log.warn(msg);
      return { detected: true, severity: 'warning', pattern: 'noProgress', message: msg };
    }

    return noDetection();
  }

  reset(): void {
    this.history = [];
  }

  getHistory(): readonly ToolCallRecord[] {
    return this.history;
  }
}

function noDetection(): LoopDetectionResult {
  return { detected: false, severity: 'none', pattern: '', message: '' };
}
