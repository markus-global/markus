import { describe, it, expect } from 'vitest';
import { namesMemoKey, parseNamesMemoKey } from './stableNames.ts';

describe('namesMemoKey', () => {
  it('is equal for two fresh arrays with the same names (the memo actually holds)', () => {
    const a = ['Carol', 'nicky', 'Alice'];
    const b = ['Carol', 'nicky', 'Alice']; // new array, same content — e.g. agents refreshed
    expect(namesMemoKey(a)).toBe(namesMemoKey(b));
    expect(a).not.toBe(b);
  });

  it('changes when a name is added, removed, renamed or reordered', () => {
    const base = namesMemoKey(['A', 'B']);
    expect(namesMemoKey(['A', 'B', 'C'])).not.toBe(base);
    expect(namesMemoKey(['A'])).not.toBe(base);
    expect(namesMemoKey(['A', 'B2'])).not.toBe(base);
    expect(namesMemoKey(['B', 'A'])).not.toBe(base);
  });

  it('round-trips (parseNamesMemoKey is the inverse)', () => {
    expect(parseNamesMemoKey(namesMemoKey(['甲', '乙 丙', '']))).toEqual(['甲', '乙 丙', '']);
    expect(parseNamesMemoKey('')).toEqual([]);
  });
});
