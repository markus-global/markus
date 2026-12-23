import { describe, expect, it } from 'vitest';
import { shouldReclaimTerminalFocus, TERMINAL_FOCUS_POINTER_GRACE_MS } from './terminalFocus.ts';

const body = {} as Element;
const composer = { tagName: 'TEXTAREA' } as unknown as Element;
const searchInput = { tagName: 'INPUT' } as unknown as Element;

describe('shouldReclaimTerminalFocus', () => {
  it('焦点悬空（body）且无近期指针事件 → 抢回（bug 形态：命令跑完焦点悬空）', () => {
    expect(shouldReclaimTerminalFocus({ active: body, body, msSincePointerDown: Infinity })).toBe(true);
  });

  it('activeElement 为 null 同样视为悬空 → 抢回', () => {
    expect(shouldReclaimTerminalFocus({ active: null, body, msSincePointerDown: Infinity })).toBe(true);
  });

  it('焦点悬空但刚发生过指针点击 → 不抢（W49：点聊天气泡后 j/k 仍是列表导航）', () => {
    expect(
      shouldReclaimTerminalFocus({ active: body, body, msSincePointerDown: TERMINAL_FOCUS_POINTER_GRACE_MS - 1 }),
    ).toBe(false);
  });

  it('指针宽限期已过（>350ms）的悬空 → 抢回', () => {
    expect(
      shouldReclaimTerminalFocus({ active: body, body, msSincePointerDown: TERMINAL_FOCUS_POINTER_GRACE_MS + 50 }),
    ).toBe(true);
  });

  it('焦点落在聊天输入框 → 不抢（无论有无指针事件）', () => {
    expect(shouldReclaimTerminalFocus({ active: composer, body, msSincePointerDown: Infinity })).toBe(false);
    expect(shouldReclaimTerminalFocus({ active: composer, body, msSincePointerDown: 10 })).toBe(false);
  });

  it('焦点落在搜索框 → 不抢', () => {
    expect(shouldReclaimTerminalFocus({ active: searchInput, body, msSincePointerDown: Infinity })).toBe(false);
  });
});