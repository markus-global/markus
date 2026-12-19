import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  optimisticStreamHintWasOnPlaceholder,
  viewIsOnStreamSession,
} from './streamSessionView.ts';

const PLACEHOLDER = '__new_chat__';

describe('session_start view adoption', () => {
  it('adopts on the new-chat placeholder, an unpinned view, or the resolved session', () => {
    expect(viewIsOnStreamSession(PLACEHOLDER, 'cs_1', PLACEHOLDER)).toBe(true);
    expect(viewIsOnStreamSession(undefined, 'cs_1', PLACEHOLDER)).toBe(true);
    expect(viewIsOnStreamSession('cs_1', 'cs_1', PLACEHOLDER)).toBe(true);
  });

  it('never yanks the view away from a sibling session chosen while send was in flight', () => {
    expect(viewIsOnStreamSession('cs_other', 'cs_1', PLACEHOLDER)).toBe(false);
  });

  it('treats null and the placeholder as a placeholder optimistic hint', () => {
    expect(optimisticStreamHintWasOnPlaceholder(null, PLACEHOLDER)).toBe(true);
    expect(optimisticStreamHintWasOnPlaceholder(PLACEHOLDER, PLACEHOLDER)).toBe(true);
    expect(optimisticStreamHintWasOnPlaceholder('cs_1', PLACEHOLDER)).toBe(false);
  });
});

describe('reattach controller ownership', () => {
  const source = readFileSync(join(__dirname, '..', 'hooks', 'useChatStream.ts'), 'utf8');

  it('aborts only the browser tab being reattached, never every session controller', () => {
    expect(source).not.toContain('for (const c of reattachCtrlsRef.current.values()) c.abort();');
    expect(source).toContain('const previous = reattachCtrlsRef.current.get(sessionId);');
    expect(source).toContain('if (previous) previous.abort();');
  });

  it('gates the sending spinner on the live session view, not the shared agent convKey', () => {
    expect(source).toContain('(activeSessionBuffer.get(convKey) ?? NEW_CHAT_PLACEHOLDER_ID) === sessionId');
    expect(source).toContain('if (viewingThisSession()) setSending(false);');
  });
});
