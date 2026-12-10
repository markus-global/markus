/**
 * Mobile Team navigation rules.
 *
 * W32 (Owner 2026-12-07) 移动端删掉 L2 团队页后，这里守卫的是**替代后的事实**：
 *
 * 1. 聊天页（L3）的返回键目标恒为 L1 roster —— 不再按「对话所属团队」回团队页。
 *    回归现场：删 L2 后 `resolveMobileChatBackHash` 仍在按旧规则算，agent 聊天页
 *    点返回落到团队群聊，而不是 L1。
 * 2. `teamChannelKey` 仍是团队频道的唯一 handle（团队频道没有 group_chats 行）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { teamChannelKey } from './mobileTeamNav.ts';

const SRC = join(__dirname, '..', '..', 'src');
const teamSource = () => readFileSync(join(SRC, 'pages', 'Team.tsx'), 'utf8');

describe('teamChannelKey', () => {
  it('builds the synthetic team channel key', () => {
    // Team channels have no group_chats row, so this key is the only handle.
    expect(teamChannelKey('team_a')).toBe('group:team_a');
  });
});

describe('W34：聊天页返回键恒回 L1（不按对话所属团队回团队页）', () => {
  it('mobileChatBackHash 直接取 PAGE.TEAM', () => {
    const src = teamSource();
    const idx = src.indexOf('const mobileChatBackHash');
    expect(idx, 'mobileChatBackHash 未找到').toBeGreaterThan(-1);
    expect(src.slice(idx, idx + 160)).toContain('PAGE.TEAM');
  });

  it('旧规则函数已删除，不得再被引用', () => {
    const src = teamSource();
    // 这条规则的前提是「回 L2」，L2 已不存在；留着就会被再次误用（本次回归的成因）。
    expect(src).not.toContain('resolveMobileChatBackHash');
    const lib = readFileSync(join(SRC, 'lib', 'mobileTeamNav.ts'), 'utf8');
    expect(lib).not.toContain('export function resolveMobileChatBackHash');
  });
});
