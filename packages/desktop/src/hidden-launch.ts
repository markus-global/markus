// Hidden auto-start launch detection (Electron 44).
//
// Electron 44 removed `openAsHidden` from the `Settings` type of
// `app.setLoginItemSettings` and `wasOpenedAsHidden` from
// `app.getLoginItemSettings` (both existed in 35.x). The `--hidden` arg we
// register ourselves is now the single source of truth for "launched hidden":
// setLoginItemSettings registers `args: ['--hidden']` on every platform, and
// main.ts reads `process.argv.includes('--hidden')` at boot. The login-item
// probe below only catches a launch whose args we did NOT register (e.g. a
// stale system login item), so it stays as a best-effort fallback.

/** True when this process was launched with the hidden-launch marker arg. */
export function launchedWithHiddenArg(argv: readonly string[]): boolean {
  return argv.includes('--hidden');
}

/** Best-effort fallback: ask Electron whether the app was opened as hidden. */
export function probeOpenedAsHidden(getLoginItemSettings: () => unknown): boolean {
  try {
    const settings = getLoginItemSettings() as { wasOpenedAsHidden?: unknown } | undefined;
    return settings?.wasOpenedAsHidden === true;
  } catch {
    return false;
  }
}

/**
 * Combined hidden-launch detection: the marker arg is authoritative; the
 * login-item probe only adds signal when the arg is absent.
 */
export function detectHiddenLaunch(
  argv: readonly string[],
  getLoginItemSettings: () => unknown,
): boolean {
  return launchedWithHiddenArg(argv) || probeOpenedAsHidden(getLoginItemSettings);
}
