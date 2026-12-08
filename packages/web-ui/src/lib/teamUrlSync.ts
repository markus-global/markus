/**
 * W6 / LN-10+LN-27 — the URL is the single source of truth for WHICH Team
 * conversation is selected. React state (chatMode / selectedAgent /
 * activeChannel / activeDmUserId) stays as the render-time mirror the whole
 * page already consumes; exactly two effects in Team.tsx bridge the two
 * directions, and this pure function holds the decision table so it is
 * unit-testable without a DOM (same pattern as lib/mobileTeamNav.ts).
 *
 *  - 'skip'    — URL and state agree, or the mismatch is intentional;
 *  - 'replace' — materialize the current conversation into the URL WITHOUT a
 *                history entry (bare `#team` on desktop, a legacy `#team/d`,
 *                or the auto-select fallback landing on a real conversation);
 *  - 'push'    — a user-driven move: ONE new history entry, so browser Back
 *                walks conversation-level history (LN-10) and the mobile
 *                three-layer machine stays consistent with the URL (LN-27).
 */
import type { TeamHashLayer } from '../routes.ts';
import { isRealConvKey } from './ConversationBufferManager.ts';

export type ConvSyncAction = 'skip' | 'replace' | 'push';

export interface ConvSyncInput {
  /** The hash's first segment addresses the Team page. */
  pageIsTeam: boolean;
  /**
   * Effective layer: the mobile layer on mobile; `'chat'` on desktop (the
   * three-layer machine is a mobile-only concept — desktop always renders the
   * chat area, so a desktop route with no conv key means "materialize").
   */
  mobileLayer: TeamHashLayer;
  /** Decoded convKey from the URL, or null when it carries none. */
  urlConvKey: string | null;
  /** makeConvKey(...) of the current React state. */
  stateConvKey: string;
  /**
   * True when direction 1 (URL → state) just applied a URL conv and the state
   * has not caught up to it yet (same-flush race). The URL is ALREADY the
   * target — writing anything now would push the STALE state conv back over
   * it (real-machine probe: Back bounced CTO→Secretary→CTO). Skip; the next
   * commit re-evaluates with the caught-up state. Consumed by every run.
   */
  appliedFromUrl: boolean;
  /** The user explicitly asked to enter the chat layer (mobile tap). */
  userIntent: boolean;
}

export function resolveConvUrlSync(input: ConvSyncInput): ConvSyncAction {
  const { pageIsTeam, mobileLayer, urlConvKey, stateConvKey, appliedFromUrl, userIntent } = input;
  // Not our page (or nothing committed yet): never touch the URL.
  if (!pageIsTeam) return 'skip';
  // Placeholder state ('_direct' / 'dm:' / 'ch:' / ''): the auto-select
  // fallback churns through these before the agent list lands — materializing
  // them would put a junk conversation in the address bar.
  if (!isRealConvKey(stateConvKey)) return 'skip';
  // URL and state agree.
  if (urlConvKey === stateConvKey) return 'skip';
  if (mobileLayer !== 'chat') {
    // Mobile parent layer (L1 roster / L2 team detail): the URL intentionally
    // shows the parent. Only an explicit "enter chat" intent moves it — the
    // auto-select fallback must NOT drag the user off the roster.
    return userIntent ? 'push' : 'skip';
  }
  // Chat layer, URL carries no conv (bare '#team' on desktop, legacy '#team/d'):
  // heal it in place — no history entry for a URL that never named a chat.
  if (urlConvKey === null) return 'replace';
  // The state is catching up to a URL application (Back/Forward/catch-up
  // flush): the URL is already the target — write NOTHING this flush.
  // (Real-machine probe 2026-12-06: writing the stale conv here made Back
  // bounce; heal-after-catch-up re-evaluates as push on the next commit.)
  if (appliedFromUrl) return 'skip';
  // The user switched conversation (URL still shows the old one): one entry.
  return 'push';
}