/**
 * Chat retry is automatic at the Agent layer (DSH-style transient policy).
 * The old message-footer "继续 / 重试" buttons and the retry-confirm modal are
 * intentionally gone: replaying a failed model request is no longer a manual
 * action, and a stream that already emitted text must not be replayed by UI.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel: string) => readFileSync(resolve(here, '..', '..', rel), 'utf8');

describe('chat retry is automatic — no manual Retry/Resume buttons', () => {
  it('MessageActions has no retry/resume controls', () => {
    const s = src('pages/ChatComponents.tsx');
    expect(s).not.toContain('onRetry');
    expect(s).not.toContain('onResume');
    expect(s).not.toContain('resumeTitle');
    expect(s).not.toContain('reaskTitle');
    expect(s).not.toContain('retryTitle');
  });

  it('Team.tsx has no retry/resume handlers or retry-confirm modal', () => {
    const s = src('pages/Team.tsx');
    expect(s).not.toContain('handleRetry');
    expect(s).not.toContain('handleResume');
    expect(s).not.toContain('executeRetry');
    expect(s).not.toContain('retryConfirm');
    expect(s).not.toContain('onRetry={');
    expect(s).not.toContain('onResume={');
  });
});
