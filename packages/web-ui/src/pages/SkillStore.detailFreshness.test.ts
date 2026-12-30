/**
 * 技能详情页 · 安装/升级之后按钮必须自己变（不用退出重进）。
 *
 * 旧 bug（老板 12-30）：`selectedBuiltin` 是 `useState<BuiltinSkill | null>()`
 * 拍下的**快照对象**；`installBuiltin()` 里 `loadBuiltin()` 换了 `builtinSkills`
 * 数组，详情里的 `skill` 还是旧对象 → 按钮一直停在「更新到 v1.1.0」，退出
 * 再进才显示「已安装」。
 *
 * 修法：只存名字，对象从 `builtinSkills` 派生（`builtinSkills.find(...)`）。
 * 这里锁住这条结构，防止有人再把快照放回 state。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = readFileSync(join(__dirname, 'SkillStore.tsx'), 'utf8');

describe('SkillStore · 内置技能详情（安装/升级后状态刷新）', () => {
  it('选中的技能按名字保存，对象由 builtinSkills 派生（不是快照 state）', () => {
    expect(src).not.toMatch(/useState<BuiltinSkill\s*\|\s*null>/);
    expect(src).toMatch(/const \[selectedBuiltinName, setSelectedBuiltinName\] = useState<string \| null>/);
    expect(src).toContain('builtinSkills.find(s => s.name === selectedBuiltinName)');
  });

  it('installBuiltin 里既刷新 installed 列表也刷新 builtin 列表', () => {
    const start = src.indexOf('const installBuiltin');
    expect(start).toBeGreaterThan(0);
    const body = src.slice(start, src.indexOf('const filteredSkillssh'));
    expect(body).toContain('await loadInstalled()');
    expect(body).toContain('await loadBuiltin()');
  });

  it('详情里的「更新到 vX / 已安装」判定读的是派生出来的 skill（installedVersion 来自刷新后的列表）', () => {
    const start = src.indexOf('if (selectedBuiltin) {');
    expect(start).toBeGreaterThan(0);
    const detail = src.slice(start, src.indexOf('setSelectedBuiltinName(null)', start));
    expect(detail).toContain('skill.installedVersion');
    expect(detail).toContain('isNewerVersion(skill.version, skill.installedVersion)');
  });
});
