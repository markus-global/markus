import { describe, it, expect } from 'vitest';
import {
  launchedWithHiddenArg,
  probeOpenedAsHidden,
  detectHiddenLaunch,
} from './hidden-launch.js';

describe('launchedWithHiddenArg', () => {
  it('is true only when the marker arg is present', () => {
    expect(launchedWithHiddenArg(['markus', '--hidden'])).toBe(true);
    expect(launchedWithHiddenArg(['markus'])).toBe(false);
    expect(launchedWithHiddenArg([])).toBe(false);
  });

  it('does not match lookalike args', () => {
    expect(launchedWithHiddenArg(['markus', '--hidden-mode'])).toBe(false);
    expect(launchedWithHiddenArg(['markus', 'hidden'])).toBe(false);
  });
});

describe('probeOpenedAsHidden', () => {
  it('reads wasOpenedAsHidden when Electron still reports it', () => {
    expect(probeOpenedAsHidden(() => ({ wasOpenedAsHidden: true }))).toBe(true);
    expect(probeOpenedAsHidden(() => ({ wasOpenedAsHidden: false }))).toBe(false);
  });

  it('Electron 44 dropped the field — absent/undefined ⇒ false, never throws', () => {
    expect(probeOpenedAsHidden(() => ({}))).toBe(false);
    expect(probeOpenedAsHidden(() => ({ wasOpenedAsHidden: undefined }))).toBe(false);
    expect(probeOpenedAsHidden(() => undefined)).toBe(false);
  });

  it('a throwing probe degrades to false', () => {
    expect(probeOpenedAsHidden(() => { throw new Error('no login items'); })).toBe(false);
  });
});

describe('detectHiddenLaunch', () => {
  it('the marker arg alone is enough (Electron 44 primary path)', () => {
    expect(detectHiddenLaunch(['markus', '--hidden'], () => ({}))).toBe(true);
  });

  it('without the arg, falls back to the probe', () => {
    expect(detectHiddenLaunch(['markus'], () => ({ wasOpenedAsHidden: true }))).toBe(true);
    expect(detectHiddenLaunch(['markus'], () => ({}))).toBe(false);
  });

  it('never throws regardless of probe behavior', () => {
    expect(detectHiddenLaunch(['markus'], () => { throw new Error('x'); })).toBe(false);
  });
});
