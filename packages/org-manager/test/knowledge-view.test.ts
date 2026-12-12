/**
 * T9 6a · knowledge.md 投影（parse ↔ render）—— 纯函数、无 IO
 *
 * 锁三件事：
 *   1. round-trip：解析再渲染回到同一份内容（这正是「文件是导出物」的可验证形式）；
 *   2. 不猜：映射表外的章节落成 manual（正文原样，不被改名成“大概是结论”）；
 *   3. 确定性：同一组行，任意输入顺序渲染出逐字节相同的 md。
 */
import { describe, it, expect } from 'vitest';
import {
  parseKnowledgeMd,
  renderKnowledgeMd,
  predicateForSection,
  normalizeKnowledgeMd,
  slugifyHeading,
} from '../src/claims/knowledge-view.js';

const SAMPLE = `# Knowledge

## procedures

run tsc -b before vitest; workspace tests import dist.

## architecture

claims 表是唯一结论表。

## lessons-learned

用夹具冒充真实数据验证 = 事故。
`;

function claimsFrom(md: string) {
  const parsed = parseKnowledgeMd(md);
  return parsed.sections
    .filter(s => !s.skipped && s.body.length > 0)
    .map((s, i) => ({
      predicate: predicateForSection(s).predicate,
      value: s.body,
      createdAt: `2026-12-10T0${i}:00:00.000Z`,
      id: `f${i}`,
    }));
}

describe('round-trip', () => {
  it('renders back to the same content it parsed (file is an export, not storage)', () => {
    const rendered = renderKnowledgeMd(claimsFrom(SAMPLE));
    expect(normalizeKnowledgeMd(rendered)).toBe(normalizeKnowledgeMd(SAMPLE));
  });

  it('is deterministic regardless of claim input order', () => {
    const claims = claimsFrom(SAMPLE);
    const shuffled = [claims[2]!, claims[0]!, claims[1]!];
    expect(renderKnowledgeMd(shuffled)).toBe(renderKnowledgeMd(claims));
  });

  it('renders the canonical section order first, then the rest alphabetically', () => {
    const rendered = renderKnowledgeMd([
      { predicate: 'agent.procedure.zebra', value: 'z', createdAt: '2026-12-10T01:00:00.000Z' },
      { predicate: 'agent.procedure.lessons-learned', value: 'l', createdAt: '2026-12-10T01:00:00.000Z' },
      { predicate: 'agent.procedure.procedures', value: 'p', createdAt: '2026-12-10T01:00:00.000Z' },
    ]);
    const order = [...rendered.matchAll(/^## (.+)$/gm)].map(m => m[1]);
    expect(order).toEqual(['procedures', 'lessons-learned', 'zebra']);
  });

  it('ignores non-knowledge families (focus / team rows never leak into the file)', () => {
    const rendered = renderKnowledgeMd([
      { predicate: 'agent.focus.today', value: 'private focus', createdAt: '2026-12-10T01:00:00.000Z' },
      { predicate: 'team.lesson.x', value: 'team lesson', createdAt: '2026-12-10T01:00:00.000Z' },
    ]);
    expect(rendered).not.toMatch(/private focus|team lesson/);
  });
});

describe('映射：不猜', () => {
  it('declared sections map to procedure / conclusion families', () => {
    const parsed = parseKnowledgeMd(SAMPLE);
    const byName = Object.fromEntries(parsed.sections.map(s => [s.name, predicateForSection(s)]));
    expect(byName['procedures']!.predicate).toBe('agent.procedure.procedures');
    expect(byName['architecture']!.predicate).toBe('agent.procedure.architecture');
    expect(byName['lessons-learned']!.predicate).toBe('agent.conclusion.lessons-learned');
    expect(byName['lessons-learned']!.manual).toBe(false);
  });

  it('undeclared sections stay manual and keep their original name verbatim', () => {
    const parsed = parseKnowledgeMd('# Knowledge\n\n## gate-design\n\nbody text\n');
    const section = parsed.sections[0]!;
    expect(section.name).toBe('gate-design');
    expect(section.manual).toBe(true);
    expect(predicateForSection(section)).toEqual({ predicate: 'agent.procedure.gate-design', manual: true });
  });

  it('the _observations buffer is skipped (it migrates from observations.json, not from md)', () => {
    const parsed = parseKnowledgeMd('# Knowledge\n\n## _observations\n\n- obs one\n');
    expect(parsed.sections[0]!.skipped).toBe('observations-buffer');
    expect(claimsFrom('# Knowledge\n\n## _observations\n\n- obs one\n')).toHaveLength(0);
  });

  it('nested ### headings stay inside their parent section body', () => {
    const parsed = parseKnowledgeMd('# K\n\n## procedures\n\n### step one\n\ndo it\n');
    expect(parsed.sections).toHaveLength(1);
    expect(parsed.sections[0]!.body).toContain('### step one');
  });

  it('slugify keeps unicode and collapses whitespace; illegal-only names become unparsed', () => {
    expect(slugifyHeading('lessons learned')).toBe('lessons-learned');
    expect(slugifyHeading('架构 总览')).toBe('架构-总览');
    expect(slugifyHeading('---------')).toBe('');
  });
});
