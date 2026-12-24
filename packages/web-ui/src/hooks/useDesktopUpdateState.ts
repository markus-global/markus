import { useCallback, useEffect, useState } from 'react';

/**
 * Desktop update state, shared by every surface that shows it.
 *
 * Two surfaces ask the same question ("is there an update, and can I install it
 * now?"): the top banner (`UpdateNotice`) and the account popover entry. Before
 * this hook they would each have subscribed to `onUpdateState` and each kept its
 * own copy — the exact "one fact, several readers" shape that produced the bugs
 * this whole update path was rebuilt to remove. One subscription, one state.
 */

/**
 * Wire format of the main-process update state.
 *
 * MIRROR of `packages/desktop/src/update-policy.ts#UpdatePhase` — it cannot be
 * imported across the process boundary, so the two unions must be changed
 * together. `up-to-date` was added on the desktop side first and this side went
 * stale until tsc caught the dead comparison in the popover.
 */
export type DesktopUpdatePhase = 'idle' | 'checking' | 'downloading' | 'ready' | 'up-to-date' | 'error';

/** Mirror of `packages/desktop/src/update-policy.ts#UpdateUnsupportedReason`. */
export type DesktopUpdateUnsupportedReason =
  | 'mas' | 'unpackaged' | 'not-installed' | 'no-appimage-env' | 'unsupported-platform';

export interface DesktopUpdateState {
  phase: DesktopUpdatePhase;
  version: string | null;
  percent: number | null;
  error: string | null;
  /**
   * Mirror of the main-process fact "the updater will never run here".
   * Null = available / not yet resolved. A control that asks for a check must
   * disable itself when this is set — see the dead-button incident note in
   * update-policy.ts.
   */
  unsupportedReason: DesktopUpdateUnsupportedReason | null;
}

/**
 * True only when the main process can actually download and install an update.
 * MAS builds report `isMAS` and are excluded on purpose: Apple owns updates
 * there (and Squirrel.Mac cannot run inside the sandbox).
 */
export function hasDesktopUpdater(api: MarkusDesktopAPI | undefined = window.markusDesktop): boolean {
  if (!api) return false;
  if (api.isMAS) return false;
  return typeof api.onUpdateState === 'function' && typeof api.installUpdate === 'function';
}

export interface UseDesktopUpdate {
  state: DesktopUpdateState | null;
  /** "Restart to update" — only meaningful while `state.phase === 'ready'`. */
  install: () => Promise<{ ok: boolean; error?: string }>;
  /** Ask the main process to check now (it downloads in the background). */
  check: () => Promise<void>;
}

export function useDesktopUpdateState(): UseDesktopUpdate {
  const [state, setState] = useState<DesktopUpdateState | null>(null);

  useEffect(() => {
    const api = window.markusDesktop;
    if (!api || !hasDesktopUpdater(api)) return;
    let cancelled = false;
    // Read once for the case where the download finished before this mounted,
    // then follow the stream. Both carry the same shape.
    api.getUpdateState?.()
      .then((initial) => { if (!cancelled && initial) setState(initial); })
      .catch(() => { /* main process not ready yet — the event stream catches up */ });
    const off = api.onUpdateState?.((next) => setState(next));
    return () => {
      cancelled = true;
      off?.();
    };
  }, []);

  const install = useCallback(async () => {
    const result = await (window.markusDesktop?.installUpdate?.() ?? Promise.resolve({ ok: false, error: 'updater-unavailable' }));
    return result;
  }, []);

  const check = useCallback(async () => {
    // The main process owns the state machine; this only asks it to run a pass.
    await Promise.resolve(window.markusDesktop?.checkForUpdates?.()).catch(() => {});
  }, []);

  return { state, install, check };
}
