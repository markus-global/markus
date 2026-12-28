/**
 * knowledge.md 的**写路径**：facts 行（D1 主体 · 第五轮返工 a/b）。
 *
 * 事实源 = facts 表（`agent.procedure.<slug>` / `agent.conclusion.<slug>` + 前言行）；
 * knowledge.md = 只读投影。本模块是 `memory_update` / `memory_organize` / `_preamble`
 * 的唯一落点：**段名 → 谓词 → facts 行**，然后由 `renderKnowledgeForSubject` 重渲染、
 * `writeKnowledgeViewAt` 落盘。生产路径上不存在第二条「直接写 md 当存储」的路。
 *
 * 迁移（b）：`migrateKnowledgeFromMarkdown` 一次性把存量 md 导入 facts 并写 marker；
 * marker 未落之前，派生视图 provider 只读磁盘、绝不覆盖（见 knowledge-refresh.ts），
 * 于是「接线首回合把 19 个 agent 的 knowledge.md 清空」这条路被结构性关掉。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FactAssertInput, FactQuery, FactRetractInput, FactSupersedeInput } from '../facts/fact-service.js';
import {
  buildKnowledgeViewFromFacts,
  KNOWLEDGE_MANUAL_SOURCE_PREFIX,
  KNOWLEDGE_PREAMBLE_PREDICATE,
  parseKnowledgeMd,
  predicateForSection,
  renderKnowledgeMd,
  slugifyHeading,
  type KnowledgeClaimRow,
  type KnowledgeFactsReader,
} from './knowledge-view.js';
import { knowledgePath, writeKnowledgeViewAt } from './taxonomy.js';
import { resolveOutputLangSource, type MemoryOutputLangSource } from './output-locale.js';

export { KNOWLEDGE_PREAMBLE_PREDICATE };

/** 生成文案的输出语言（zh 才中文；缺省 en —— 纯渲染器不读宿主 locale）。 */
function outputLangOf(binding: KnowledgeFactsBinding): 'en' | 'zh' {
  return resolveOutputLangSource(binding.lang);
}

/** 迁移 marker：文件存在 ⇒ 该 agent 的 md 已完成一次性导入，视图可以开始覆盖。 */
export const KNOWLEDGE_MIGRATION_MARKER = '.knowledge-facts-migrated';

/** 写口返回的最小形状（`SqliteFactService` 的 assert / supersede 天然满足）。 */
interface FactWriteOutcome {
  status: string;
  fact?: { id: string };
  code?: string;
  message?: string;
}

/** facts 写口：读（`queryActive`）+ 两条唯一写原语，不反向依赖具体实现。 */
export interface KnowledgeFactsWriter extends KnowledgeFactsReader {
  assert(input: FactAssertInput): FactWriteOutcome;
  supersede(input: FactSupersedeInput): FactWriteOutcome;
  /**
   * C 缺陷（2026-12-12）：删除 = **墓碑事件**（deletedAt），不是 supersede 成空正文。
   * 必需（非可选）：删一个知识段是写口的基本动作，部署漏实现就不该静默退化成「删不掉」。
   */
  retract(input: FactRetractInput): FactWriteOutcome;
}

/** 绑定：哪个 agent 的知识，落到哪个 facts 写口。 */
export interface KnowledgeFactsBinding {
  facts: KnowledgeFactsWriter;
  subjectId: string;
  /** provenance：WorkUnit 引用。缺省 `memory:knowledge.md`（memory_update 是本卡唯一写者）。 */
  workUnitRef?: string;
  /**
   * 生成文案（横幅、reason）的输出语言。装配点传 `() => resolveMemoryOutputLang()`
   * 以跟随 UI locale；缺省 `'en'`（渲染器纯函数默认，不读宿主 locale）。
   */
  lang?: MemoryOutputLangSource;
}

const DEFAULT_WORK_UNIT_REF = 'memory:knowledge.md';

/** 归一空白：迁移前后逐段对账只判「正文还在不在」，不判排版。 */
function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** 去掉 `# Title` 与 HTML 注释后剩下的正文（判「文件里到底有没有东西」）。 */
function stripHeader(content: string): string {
  return content
    .split('\n')
    .filter(line => {
      const t = line.trim();
      return t.length > 0 && !/^#{1,2}\s+Knowledge$/i.test(t) && !/^##\s+Your Knowledge$/i.test(t) && !t.startsWith('<!--');
    })
    .join('\n')
    .trim();
}

export function knowledgeMarkerPath(dataDir: string): string {
  return join(dataDir, KNOWLEDGE_MIGRATION_MARKER);
}

/** marker 存在 ⇒ 该 agent 已完成 md → facts 一次性导入。 */
export function isKnowledgeMigrationDone(dataDir: string): boolean {
  return existsSync(knowledgeMarkerPath(dataDir));
}

/** 段名 → 谓词：与解析器同一张映射表（`predicateForSection`），不另立口径。 */
export function knowledgePredicateForSection(sectionName: string): string {
  const slug = slugifyHeading(sectionName) || 'unparsed';
  return predicateForSection({ name: sectionName, slug, body: '', manual: false }).predicate;
}

function assertInput(
  binding: KnowledgeFactsBinding,
  predicate: string,
  value: unknown,
  sourceRef: string,
): FactAssertInput {
  return {
    subjectKind: 'agent',
    subjectId: binding.subjectId,
    predicate,
    value,
    workUnitRef: binding.workUnitRef ?? DEFAULT_WORK_UNIT_REF,
    assertedBy: binding.subjectId,
    sourceRefs: [sourceRef],
    confidence: 1,
  };
}

function queryRows(binding: KnowledgeFactsBinding, predicate: string): KnowledgeClaimRow[] {
  const query: FactQuery = {
    subjectKind: 'agent',
    subjectId: binding.subjectId,
    predicate,
    // 与导出视图同口径：draft 也要读（目录 [CLAIMS:] 才过滤 draft），漏传会静默丢段。
    states: ['active', 'draft'],
    limit: 50,
  };
  return binding.facts
    .queryActive(query)
    .map(r => ({
      predicate: r.predicate,
      value: typeof r.value === 'string' ? r.value : JSON.stringify(r.value),
      createdAt: r.createdAt,
      id: r.id,
      sourceRefs: r.sourceRefs,
    }))
    .sort((a, b) => (a.createdAt === b.createdAt ? (b.id ?? '').localeCompare(a.id ?? '') : b.createdAt.localeCompare(a.createdAt)));
}

/**
 * 覆盖写一个章节：存在当前行 ⇒ `supersede`（历史不重写）；不存在 ⇒ `assert`。
 * 正文相同则 no-op（幂等：同一份知识重复写不产生历史行）。
 */
export function writeKnowledgeSection(
  binding: KnowledgeFactsBinding,
  sectionName: string,
  body: string,
  opts?: { sourceRef?: string; reason?: string; predicateOverride?: string },
): { ok: boolean; predicate: string; reason?: string } {
  const predicate = opts?.predicateOverride ?? knowledgePredicateForSection(sectionName);
  const sourceRef = opts?.sourceRef ?? `knowledge.md#${sectionName}`;
  const existing = queryRows(binding, predicate);

  if (existing.length > 0) {
    const current = existing[0];
    if (current.value.trim() === body.trim()) return { ok: true, predicate };
    const res = binding.facts.supersede({
      ...assertInput(binding, predicate, body, sourceRef),
      supersededFactId: current.id!,
      reason: opts?.reason ?? (outputLangOf(binding) === 'zh'
        ? 'knowledge section overwrite (memory_update; knowledge.md 是投影)'
        : 'knowledge section overwrite (memory_update; knowledge.md is derived)'),
    });
    if (res.status !== 'asserted') return { ok: false, predicate, reason: res.message ?? res.status };
    return { ok: true, predicate };
  }

  if (body.trim().length === 0) return { ok: true, predicate };
  const res = binding.facts.assert(assertInput(binding, predicate, body, sourceRef));
  if (res.status !== 'asserted') return { ok: false, predicate, reason: res.message ?? res.status };
  return { ok: true, predicate };
}

/**
 * 删除一个章节 = **墓碑事件**（`retract`：state→superseded + deletedAt）。
 *
 * C 缺陷（2026-12-12）：旧实现用 `supersede(value:'')` 写一条空正文墓碑 —— 那会被
 * 真实的 `validateProse` 拒（空结论不是结论），于是生产删段被自己的校验器拒掉。
 * 现在走专职 `retract`：不写空正文、不插新行，只把当前行标成「已删除」，历史仍可查。
 */
export function removeKnowledgeSection(
  binding: KnowledgeFactsBinding,
  sectionName: string,
): { ok: boolean; removedChars: number; reason?: string } {
  const predicate = knowledgePredicateForSection(sectionName);
  const existing = queryRows(binding, predicate);
  if (existing.length === 0) return { ok: true, removedChars: 0 };
  const current = existing[0];
  const res = binding.facts.retract({
    factId: current.id!,
    reason: `forget: knowledge section "${sectionName}" removed by memory_update (tombstone event)`,
  });
  if (res.status !== 'asserted') return { ok: false, removedChars: 0, reason: res.message ?? res.status };
  return { ok: true, removedChars: current.value.length };
}

/** 前言（`# Knowledge` 之后的散文）写 facts，不是章节。 */
export function writeKnowledgePreamble(
  binding: KnowledgeFactsBinding,
  text: string,
): { ok: boolean; reason?: string } {
  const body = text.trim();
  const existing = queryRows(binding, KNOWLEDGE_PREAMBLE_PREDICATE);
  const sourceRef = 'knowledge.md#preamble';
  if (existing.length === 0) {
    if (body.length === 0) return { ok: true };
    const res = binding.facts.assert(assertInput(binding, KNOWLEDGE_PREAMBLE_PREDICATE, body, sourceRef));
    return res.status === 'asserted' ? { ok: true } : { ok: false, reason: res.message ?? res.status };
  }
  const current = existing[0];
  if (current.value.trim() === body) return { ok: true };
  const res = binding.facts.supersede({
    ...assertInput(binding, KNOWLEDGE_PREAMBLE_PREDICATE, body, sourceRef),
    supersededFactId: current.id!,
    reason: outputLangOf(binding) === 'zh'
      ? 'preamble overwrite (memory_update; knowledge.md 是投影)'
      : 'preamble overwrite (memory_update; knowledge.md is derived)',
  });
  return res.status === 'asserted' ? { ok: true } : { ok: false, reason: res.message ?? res.status };
}

/** 读前言正文（facts 行，非渲染文本）。 */
export function readKnowledgePreamble(binding: KnowledgeFactsBinding): string {
  const rows = queryRows(binding, KNOWLEDGE_PREAMBLE_PREDICATE);
  return rows[0]?.value ?? '';
}

/** facts → knowledge.md 文本（与注入侧、导出侧同一渲染器）。 */
export function renderKnowledgeForSubject(binding: KnowledgeFactsBinding): string {
  return buildKnowledgeViewFromFacts(binding.facts, {
    subjectId: binding.subjectId,
    lang: outputLangOf(binding),
  });
}

/** 读一个章节的正文：读的也是渲染结果（读口唯一，不另立格式）。 */
export function readKnowledgeSection(binding: KnowledgeFactsBinding, sectionName: string): string {
  const content = renderKnowledgeForSubject(binding);
  const escaped = sectionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = content.match(new RegExp(`## ${escaped}\\n([\\s\\S]*?)(?=\\n## |$)`));
  return match?.[1]?.trim() ?? '';
}

export interface KnowledgeMigrationReadings {
  ok: boolean;
  alreadyMigrated: boolean;
  importedSections: number;
  importedPreambleChars: number;
  mdBytesBefore: number;
  mdBytesAfter: number;
  failures: string[];
}

/**
 * 一次性幂等导入：存量 knowledge.md → facts 行，成功后写 marker 并把 md 重渲染。
 *
 * 失败面：任一段被 facts 写口拒绝 ⇒ 不写 marker、**不动 md**（原文件仍可读），把原因带回去。
 * 只有全部段落地后才渲染覆盖 —— 「迁移没成功就先把文件清了」这条被结构关掉。
 */
export function migrateKnowledgeFromMarkdown(
  dataDir: string,
  binding: KnowledgeFactsBinding,
): KnowledgeMigrationReadings {
  const file = knowledgePath(dataDir);
  const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const mdBytesBefore = Buffer.byteLength(before, 'utf8');

  if (isKnowledgeMigrationDone(dataDir)) {
    return {
      ok: true,
      alreadyMigrated: true,
      importedSections: 0,
      importedPreambleChars: 0,
      mdBytesBefore,
      mdBytesAfter: mdBytesBefore,
      failures: [],
    };
  }

  const parsed = parseKnowledgeMd(before);
  const sections = parsed.sections.filter(s => s.skipped === undefined);
  const failures: string[] = [];
  let importedSections = 0;
  let skippedEmpty = 0;

  // 铁条 1：解析出 0 段但文件里有正文 ⇒ 不迁、不标、不覆盖。
  // 真实数据里存在「嵌套快照」形态的 knowledge.md（`## Your Knowledge` 里再嵌 `## procedures`），
  // 按 `^## ` 切会得 0 段；若照旧流程往下走，marker 一落 + 渲染一写，正文就被清空了。
  const meaningfulBody = stripHeader(before);
  if (sections.length === 0 && meaningfulBody.length > 0) {
    return {
      ok: false,
      alreadyMigrated: false,
      importedSections: 0,
      importedPreambleChars: 0,
      mdBytesBefore,
      mdBytesAfter: mdBytesBefore,
      failures: [`parse yielded 0 sections but file has ${meaningfulBody.length} chars of body; refusing to overwrite (atypical/nested layout needs a dedicated pass)`],
    };
  }
  /**
   * slug 碰撞：两个不同标题可能归一到同一个谓词尾段（大小写/标点/emoji 被抹平），
   * 直接写会让后一段 supersede 前一段 —— **静默丢正文**。撞了就追加 `-2/-3` 让两段都留住，
   * 显示名仍用 `manual:knowledge.md#<原名>` 还原（谓词尾段是内部名，不是标题）。
   */
  const usedPredicates = new Set<string>();
  for (const sec of sections) {
    if (sec.body.trim().length === 0) {
      skippedEmpty += 1;
      continue;
    }
    let predicate = knowledgePredicateForSection(sec.name);
    if (usedPredicates.has(predicate)) {
      let n = 2;
      while (usedPredicates.has(`${predicate}-${n}`)) n += 1;
      predicate = `${predicate}-${n}`;
    }
    usedPredicates.add(predicate);
    const res = writeKnowledgeSection(binding, sec.name, sec.body, {
      sourceRef: `${KNOWLEDGE_MANUAL_SOURCE_PREFIX}${sec.name}`,
      reason: outputLangOf(binding) === 'zh'
        ? 'knowledge.md 存量迁移（一次性导入）'
        : 'knowledge.md legacy migration (one-time import)',
      predicateOverride: predicate,
    });
    if (res.ok) importedSections += 1;
    else failures.push(`${sec.name}: ${res.reason ?? 'rejected'}`);
  }
  if (skippedEmpty > 0) failures.push(...[]); // 空正文段不导入也不计失败（无内容可丢）

  // 前言：去掉 `# Knowledge` 标题与派生横幅注释后的散文正文。
  const preambleBody = parsed.preamble
    .split('\n')
    .filter(line => {
      const t = line.trim();
      return t.length > 0 && !/^#\s+knowledge$/i.test(t) && !t.startsWith('<!--');
    })
    .join('\n')
    .trim();
  if (preambleBody.length > 0) {
    const res = writeKnowledgePreamble(binding, preambleBody);
    if (!res.ok) failures.push(`preamble: ${res.reason ?? 'rejected'}`);
  }

  if (failures.length > 0) {
    return {
      ok: false,
      alreadyMigrated: false,
      importedSections,
      importedPreambleChars: preambleBody.length,
      mdBytesBefore,
      mdBytesAfter: mdBytesBefore,
      failures,
    };
  }

  const rendered = renderKnowledgeForSubject(binding);

  // 铁条 2：写前先拿渲染结果对原文件逐段对账（标题 + 正文归一后比对）。
  // 任何一段对不上 ⇒ 不写 marker、不动 md：宁可「未迁移」（视图保持只读），不可静默丢正文。
  const renderedBodies = new Set(
    parseKnowledgeMd(rendered).sections.map(s => `${s.name}<<>>${collapse(s.body)}`),
  );
  const lost = sections
    .filter(s => s.body.trim().length > 0 && !renderedBodies.has(`${s.name}<<>>${collapse(s.body)}`))
    .map(s => s.name);
  if (lost.length > 0) {
    return {
      ok: false,
      alreadyMigrated: false,
      importedSections,
      importedPreambleChars: preambleBody.length,
      mdBytesBefore,
      mdBytesAfter: mdBytesBefore,
      failures: [`render round-trip lost ${lost.length} section(s): ${lost.slice(0, 5).join(' | ')}`],
    };
  }

  const mdBytesAfter = Buffer.byteLength(rendered, 'utf8');
  writeKnowledgeViewAt(file, rendered);
  writeFileSync(
    knowledgeMarkerPath(dataDir),
    JSON.stringify(
      {
        at: new Date().toISOString(),
        importedSections,
        skippedEmptySections: skippedEmpty,
        importedPreambleChars: preambleBody.length,
        mdBytesBefore,
        mdBytesAfter,
      },
      null,
      2,
    ),
    'utf8',
  );
  return {
    ok: true,
    alreadyMigrated: false,
    importedSections,
    importedPreambleChars: preambleBody.length,
    mdBytesBefore,
    mdBytesAfter,
    failures: [],
  };
}
