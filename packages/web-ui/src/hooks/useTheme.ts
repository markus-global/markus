import { useState, useEffect, useCallback } from 'react';

export type ThemeMode = 'system' | 'light' | 'dark' | 'cyberpunk' | 'mono';

export const THEME_OPTIONS: Array<{ value: ThemeMode; label: string }> = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'cyberpunk', label: 'Cyberpunk' },
  { value: 'mono', label: 'Mono' },
];

const STORAGE_KEY = 'markus-theme';

function applyTheme(mode: ThemeMode) {
  const html = document.documentElement;
  html.classList.remove('light', 'dark', 'cyberpunk', 'mono');
  if (mode === 'light') html.classList.add('light');
  else if (mode === 'dark') html.classList.add('dark');
  else if (mode === 'cyberpunk') html.classList.add('cyberpunk');
  else if (mode === 'mono') html.classList.add('mono');
}

function getStored(): ThemeMode {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v === 'midnight') {
      localStorage.setItem(STORAGE_KEY, 'dark');
      return 'dark';
    }
    if (v === 'light' || v === 'dark' || v === 'system' || v === 'cyberpunk' || v === 'mono') return v;
  } catch { /* ignore */ }
  return 'system';
}

export function useTheme() {
  const [mode, setModeState] = useState<ThemeMode>(getStored);

  const setMode = useCallback((m: ThemeMode) => {
    setModeState(m);
    try { localStorage.setItem(STORAGE_KEY, m); } catch { /* ignore */ }
    // Mirror the choice to the desktop shell: the splash is painted by the
    // main process on the NEXT boot, before any renderer exists, and cannot
    // read this localStorage — same pattern as the language mirror in Settings.
    try { void window.markusDesktop?.setTheme?.(m); } catch { /* ignore */ }
    applyTheme(m);
  }, []);

  useEffect(() => {
    applyTheme(mode);
  }, [mode]);

  // The desktop activity windows share the same origin and localStorage. When
  // the main window switches theme, follow it without requiring a reload.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY) setModeState(getStored());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  return { mode, setMode } as const;
}
