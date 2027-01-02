export type ShortcutGroupId = 'layout' | 'navigation' | 'search' | 'rightPanel' | 'terminal' | 'tasks' | 'team' | 'help';

export type ShortcutDef = {
  id: string;
  group: ShortcutGroupId;
  /** Keys without platform modifier — e.g. ['B'] or ['Shift', ']'] */
  keys: string[];
  /** i18n default English label */
  label: string;
  labelKey?: string;
  /**
   * When set, shortcut help only shows this entry on the matching page.
   * `any` (default) = always shown. Bare keys (no ⌘) that collide with page-local
   * Cmd shortcuts are scoped to avoid confusion in the help modal.
   */
  page?: 'team' | 'work' | 'deliverables' | 'store' | 'any';
  /** If true, keys are shown without ⌘/Ctrl prefix (vim-style bare keys). */
  bare?: boolean;
};

export const KEYBOARD_SHORTCUTS: ShortcutDef[] = [
  // ── Layout (modifier) ────────────────────────────────────────────────────
  { id: 'toggle-left', group: 'layout', keys: ['B'], label: 'Toggle left sidebar (L0 + page L1)', labelKey: 'shortcuts.toggleLeft', page: 'any' },
  { id: 'help', group: 'help', keys: ['/'], label: 'Show keyboard shortcuts', labelKey: 'shortcuts.help', page: 'any' },
  { id: 'search', group: 'search', keys: ['P'], label: 'Global search', labelKey: 'shortcuts.search', page: 'any' },

  // ── Pane navigation (vim H/J/K/L) ─────────────────────────────────────────
  { id: 'nav-l0-jk', group: 'navigation', keys: ['J / K'], label: 'L0: switch page up / down', labelKey: 'shortcuts.navL0Jk', page: 'any', bare: true },
  { id: 'nav-l0-l', group: 'navigation', keys: ['L'], label: 'L0: enter page L1 (Team / Tasks / Output / Store / Settings)', labelKey: 'shortcuts.navL0L', page: 'any', bare: true },
  { id: 'nav-l0-h', group: 'navigation', keys: ['H'], label: 'From page L1: focus app rail (L0)', labelKey: 'shortcuts.navL0H', page: 'any', bare: true },
  { id: 'settings-back', group: 'navigation', keys: ['H'], label: 'Settings: go back to previous page', labelKey: 'shortcuts.settingsBack', page: 'any', bare: true },
  { id: 'nav-jk-settings', group: 'navigation', keys: ['J / K'], label: 'Settings L1: switch settings tabs', labelKey: 'shortcuts.navJkSettings', page: 'any', bare: true },
  { id: 'nav-hl-work', group: 'navigation', keys: ['H / L'], label: 'Tasks: item list ↔ project L1 ↔ app rail', labelKey: 'shortcuts.navHlWork', page: 'work', bare: true },
  { id: 'nav-jk-work', group: 'navigation', keys: ['J / K'], label: 'Tasks: move project / item selection', labelKey: 'shortcuts.navJkWork', page: 'work', bare: true },
  { id: 'nav-hl-team', group: 'navigation', keys: ['H / L'], label: 'Team: L0 ↔ L1 ↔ L2 (L ignored on deepest pane)', labelKey: 'shortcuts.navHlTeam', page: 'team', bare: true },
  { id: 'nav-jk-team', group: 'navigation', keys: ['J / K'], label: 'Team L1: move roster selection', labelKey: 'shortcuts.navJkTeam', page: 'team', bare: true },
  { id: 'nav-jk-team-l2', group: 'navigation', keys: ['J / K'], label: 'Team L2: move team member selection', labelKey: 'shortcuts.navJkTeamL2', page: 'team', bare: true },
  { id: 'nav-jk-deliverables', group: 'navigation', keys: ['J / K'], label: 'Output L1: move deliverable selection', labelKey: 'shortcuts.navJkDeliverables', page: 'deliverables', bare: true },
  { id: 'nav-jk-store', group: 'navigation', keys: ['J / K'], label: 'Store L1: switch store tabs', labelKey: 'shortcuts.navJkStore', page: 'store', bare: true },

  // ── Tasks (page-local Cmd) ───────────────────────────────────────────────
  { id: 'toggle-project-detail', group: 'tasks', keys: ['J'], label: 'Toggle project detail (Tasks)', labelKey: 'shortcuts.toggleProjectDetail', page: 'work' },
  { id: 'toggle-item-detail', group: 'tasks', keys: ['L'], label: 'Toggle task / requirement detail (Tasks)', labelKey: 'shortcuts.toggleItemDetail', page: 'work' },
  { id: 'cycle-board', group: 'tasks', keys: ['Ctrl', 'Tab'], label: 'Cycle Tasks views', labelKey: 'shortcuts.cycleBoard', page: 'work', bare: true },

  // ── Team Chat (page-local Cmd) ───────────────────────────────────────────
  { id: 'new-conversation', group: 'team', keys: ['N'], label: 'New conversation', labelKey: 'shortcuts.newConversation', page: 'team' },
  // W49：Vimium 式输入模式。列表态 j/k 只移动选中，不抢焦点；
  // I 进输入模式，Esc 退回来继续导航。
  // 两者都是**裸键**（Team.tsx 的 i 分支直接 `if (e.ctrlKey) return`，Esc 就是 Escape）：
  // 少了 `bare` 会把说明写成 Ctrl+I / Ctrl+Esc —— 不存在的键位（Owner 2027-01-02 报）。
  { id: 'focus-composer', group: 'team', keys: ['I'], label: 'Focus message box (insert mode)', labelKey: 'shortcuts.focusComposer', page: 'team', bare: true },
  { id: 'leave-composer', group: 'team', keys: ['Esc'], label: 'Leave message box → back to list navigation', labelKey: 'shortcuts.leaveComposer', page: 'team', bare: true },
  { id: 'cycle-session-tab', group: 'team', keys: ['Ctrl', 'Tab'], label: 'Next conversation tab', labelKey: 'shortcuts.cycleSessionTab', page: 'team' },
  { id: 'cycle-session-tab-prev', group: 'team', keys: ['Ctrl', 'Shift', 'Tab'], label: 'Previous conversation tab', labelKey: 'shortcuts.cycleSessionTabPrev', page: 'team' },
  { id: 'toggle-browser', group: 'team', keys: ['L'], label: 'Toggle right panel · Browser', labelKey: 'shortcuts.toggleBrowser', page: 'team' },
  { id: 'toggle-terminal', group: 'team', keys: ['J'], label: 'Toggle right panel · Terminal', labelKey: 'shortcuts.toggleTerminal', page: 'team' },
  { id: 'next-tab', group: 'rightPanel', keys: ['Shift', ']'], label: 'Next right-panel tab', labelKey: 'shortcuts.nextTab', page: 'team' },
  { id: 'prev-tab', group: 'rightPanel', keys: ['Shift', '['], label: 'Previous right-panel tab', labelKey: 'shortcuts.prevTab', page: 'team' },
  { id: 'tab-n', group: 'rightPanel', keys: ['1…9'], label: 'Jump to Nth right-panel tab', labelKey: 'shortcuts.tabN', page: 'team' },
  { id: 'close-tab', group: 'rightPanel', keys: ['W'], label: 'Close right-panel tab', labelKey: 'shortcuts.closeTab', page: 'team' },
  { id: 'new-tab', group: 'rightPanel', keys: ['T'], label: 'New browser tab / shell', labelKey: 'shortcuts.newTab', page: 'team' },
  { id: 'term-search', group: 'terminal', keys: ['F'], label: 'Search in terminal', labelKey: 'shortcuts.termSearch', page: 'team' },
  { id: 'term-to-chat', group: 'terminal', keys: ['Shift', 'A'], label: 'Add terminal selection to chat', labelKey: 'shortcuts.termToChat', page: 'team' },
];

export function formatShortcutKeys(keys: string[], isMac: boolean, bare?: boolean): string {
  if (bare || keys[0] === 'Ctrl' || keys[0] === 'Tab' || keys[0] === 'J / K' || keys[0] === 'H / L') {
    return keys.join(keys[0] === 'Ctrl' ? '+' : ' ');
  }
  // `bare` is the ONLY signal that a key is vim-style (no ⌘/Ctrl). A letter
  // lookup ("single H/L/J/K → bare") used to override it and printed the
  // right-panel toggles as `L` / `J` — chords that don't exist (Owner
  // 2027-01-02). One declared fact, one rendering path.
  const mod = isMac ? '⌘' : 'Ctrl';
  return [mod, ...keys].join(isMac ? '' : '+');
}

/**
 * Windows/Linux only: does a Ctrl+letter chord landing INSIDE the embedded
 * terminal belong to the terminal (true) or to the shell (false)?
 *
 * The shell keeps exactly the two right-panel toggles: they are the only
 * keyboard way OUT of a focused terminal — Ctrl+J opens the terminal panel, so
 * the same chord has to close it again, and Ctrl+L must still reach the browser
 * panel. Everything else stays with the shell program (PSReadLine: Ctrl+W
 * delete-word, Ctrl+B back-char, Ctrl+T transpose).
 */
export function terminalOwnsCtrlLetter(key: string): boolean {
  const k = key.toLowerCase();
  return k !== 'j' && k !== 'l';
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return target.closest('.xterm') !== null;
}

export function isXtermTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.closest('.xterm') !== null;
}
