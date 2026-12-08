import { useSyncExternalStore } from 'react';

/**
 * 团队主题色的人工覆盖（W22）。
 *
 * 默认色是 teamId 哈希算出来的（lib/teamTint），不需要存；这里只存「用户改成了哪个」。
 * 存 localStorage 而不是后端：TeamInfo 没有 color 字段（已核对），而这是纯展示偏好。
 * 删掉某条记录 = 还原默认值，不存在第三种状态。
 */
const STORAGE_KEY = 'markus_team_tint_overrides';

export type TeamTintOverrides = Record<string, number>;

let cache: TeamTintOverrides | null = null;
const listeners = new Set<() => void>();

function readFromStorage(): TeamTintOverrides {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: TeamTintOverrides = {};
    for (const [teamId, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isInteger(v)) out[teamId] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function read(): TeamTintOverrides {
  if (!cache) cache = readFromStorage();
  return cache;
}

function emit() {
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getTeamTintOverride(teamId: string): number | null {
  const v = read()[teamId];
  return v == null ? null : v;
}

/** `index = null` → 删掉覆盖，回到哈希默认值。 */
export function setTeamTintOverride(teamId: string, index: number | null): void {
  const next: TeamTintOverrides = { ...read() };
  if (index == null) delete next[teamId];
  else next[teamId] = index;
  cache = next;
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* 隐私模式：仅本次会话生效 */ }
  emit();
}

/** 全量覆盖表（订阅用）：列表里渲染多个团队只需要一个订阅点。 */
export function useTeamTintOverrides(): TeamTintOverrides {
  return useSyncExternalStore(subscribe, read, read);
}

export function useTeamTintOverride(teamId: string): number | null {
  const all = useTeamTintOverrides();
  const v = all[teamId];
  return v == null ? null : v;
}
