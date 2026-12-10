/**
 * Source-invariant guards for the single-writer buffer contract (W42-5).
 *
 * The runtime behaviour is covered by `ConversationBufferManager.singleWriter.test.ts`
 * and `useConversationBuffers.test.tsx`; these guards pin the structural
 * invariants that make the old bug **unrepresentable** rather than merely fixed
 * at one call site. Each assertion says what the OLD code did, i.e. how it turns
 * red if the regression comes back:
 *
 *  · `bufferIdFor` (the `sessionId ?? view.get(key) ?? key` default) — old code
 *    had exactly that one private helper; it is gone.
 *  · `Team.tsx` wrote the transcript through raw `setMessages` in 16 places,
 *    bypassing the manager (a second writer of the same fact). Now 0.
 *  · the preview typewriter only mutated React state; it must write the buffer.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = (...p: string[]) => readFileSync(resolve(here, '..', ...p), 'utf8');

const count = (text: string, needle: string) => text.split(needle).length - 1;

describe('single-writer guards — manager', () => {
  const manager = src('lib', 'ConversationBufferManager.ts');

  it('the view-guessing default is gone (old: `sessionId ?? this.view.get(key) ?? key`)', () => {
    expect(count(manager, 'bufferIdFor')).toBe(0);
    expect(count(manager, 'sessionId ?? this.view.get(key)')).toBe(0);
  });

  it('every message write resolves through the explicit target (no optional 3rd param)', () => {
    // Old signature: `updateMessages(key, updater, sessionId?: string | null)`
    expect(manager).not.toMatch(/updateMessages\([^)]*sessionId\?:/s);
    expect(manager).toContain('resolveBufferId');
  });
});

describe('single-writer guards — hook surface', () => {
  const hook = src('hooks', 'useConversationBuffers.ts');

  it('does not expose raw setMessages to components (old: `messages, setMessages,` in the return object)', () => {
    // The useState declaration is fine; what must be gone is the returned raw setter.
    expect(hook).not.toMatch(/\n\s*messages, setMessages,/);
    // The only remaining display writer is the guarded projection helper.
    expect(hook).toContain('resetDisplay');
    expect(hook).toContain('setDisplayFromBuffer');
  });

  it('the rAF flush reads the conversation at FIRE time, not the arming call', () => {
    // Old body captured `key` and used it inside the requestAnimationFrame callback.
    const rafBlock = hook.slice(hook.indexOf('const updateConvMsgsRaf'), hook.indexOf('const appendConvActivity'));
    expect(rafBlock).toContain('rafPendingKeys.current.add(key)');
    expect(rafBlock).toContain('const curKey = mgr.current.currentConvKey;');
    expect(rafBlock).not.toContain('getMessages(key)');
  });
});

describe('single-writer guards — Team.tsx', () => {
  const team = src('pages', 'Team.tsx');

  it('no direct transcript writes bypass the manager (old: 16 `setMessages(` occurrences)', () => {
    expect(count(team, 'setMessages(')).toBe(0);
  });

  it('the preview typewriter writes the buffer (old: setMessages only → state/buffer fork)', () => {
    expect(team).toContain('updateConvMsgs(twKey()');
    expect(count(team, 'setInterval(() => {')).toBeGreaterThanOrEqual(1);
  });

  it('WS proactive messages route by a DEFINITE session id, never by the current view', () => {
    expect(team).not.toContain('const proactiveSession = sessionId || activeSessionId;');
    expect(team).toContain("sessions.find(s => s.agentId === agentId && s.isMain)?.id");
  });
});
