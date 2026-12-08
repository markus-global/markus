/**
 * tabDefs — Shared tab definitions for the Team page.
 *
 * Extracted from Team.tsx so tabLabel/tabIcon/isProfileTab and the tab lists
 * can be imported without creating a circular dependency: AgentProfile /
 * TeamProfile export the definition tables, and neither imports this file.
 * Team.tsx is the only importer (plus any future tab-aware UI).
 */
import type { TFunction } from 'i18next';
import type { IconName } from '../components/Icon.tsx';
import { TAB_DEF as AGENT_TAB_DEF } from './AgentProfile.tsx';
import { TABS as TEAM_TABS } from './TeamProfile.tsx';

export type MainTab = 'chat' | 'profile'
  | 'overview' | 'mind' | 'files' | 'tools' | 'memory' | 'deliverables'
  | 'announcements' | 'norms' | 'settings';

/**
 * Agent 的 tab 只有三个：聊天 / 概览 / 产出。
 *
 * 原先 mind / files / tools / memory 各自占一个 tab（共 7 个），把选择成本推给了
 * 用户。它们现在都是概览页里默认收起的折叠分组（见 AgentProfile 的 OverviewTab
 * 与 LEGACY_TAB_SECTION）——注意是「收进概览」而不是「堆进概览」：砍 tab 本身不
 * 减少内容，只把内容换到一个更长的页面上，所以详情必须默认收起且展开才挂载。
 */
export const AGENT_TABS: MainTab[] = ['chat', 'overview', 'deliverables'];
// W25（Owner 2026-12-07）：团队只保留 聊天 / 概览 两个 tab。
// 公告、规范不再是顶层 tab，而是概览页里的**子 tab**（位置：设置项下方、删除项上方）。
export const TEAM_TAB_SET: MainTab[] = ['chat', 'overview'];

export function tabLabel(tab: MainTab, t: TFunction): string {
  if (tab === 'chat') return t('page.chatTitle');
  const agentDef = AGENT_TAB_DEF.find(d => d.key === tab);
  if (agentDef) return t(`agent:tabs.${tab}`);
  const teamDef = TEAM_TABS.find(d => d.key === tab);
  if (teamDef) return t(teamDef.labelKey);
  return tab;
}

/** 返回 tab 的**图标名字**（不是字符）：渲染细节交给 `<Icon>`，数据层只存名字。 */
export function tabIcon(tab: MainTab): IconName {
  if (tab === 'chat') return 'message';
  const agentDef = AGENT_TAB_DEF.find(d => d.key === tab);
  const teamDef = TEAM_TABS.find(d => d.key === tab);
  return (agentDef?.icon ?? teamDef?.icon ?? 'dot') as IconName;
}

export function isProfileTab(tab: MainTab): boolean {
  return tab !== 'chat';
}
