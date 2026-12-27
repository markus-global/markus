/**
 * knowledge.md —— **导出物**（T9 6a）。
 *
 * 设计稿 §5.6.3：文件从「存储」降为「投影」。一张结论表 + 三个派生视图；
 * 本文件是视图①的**唯一**格式定义 —— 解析（md -> 行）与渲染（行 -> md）
 * 都在这里，于是「迁移能不能 round-trip」是一个可测的函数性质，
 * 而不是脚本里的一段一次性代码。
 *
 * 两条纪律：
 *   1. **不猜**：章节名 -> 谓词族的映射是一张声明的表（`SECTION_FAMILIES`）。
 *      不在表里的章节不当成「大概是结论」，而是落成 `manual`：正文原样保留、
 *      行按 draft 写、来源里留一条 `manual:knowledge.md#<原名>` 标记。
 *   2. **确定性**：同样的行集合渲染出逐字节相同的 md（章节顺序、段内顺序都是
 *      显式排序），否则「内容可 diff」这句验收没法执行。
 */

import type { FactQuery } from '../facts/fact-service.js';
import type { MemoryOutputLang } from './output-locale.js';

/** 章节名 -> 族。表里没有的章节一律按 manual 处理。 */
const SECTION_FAMILIES: Readonly<Record<string, 'agent.procedure' | 'agent.conclusion'>> = {
  procedures: 'agent.procedure',
  architecture: 'agent.procedure',
  conventions: 'agent.procedure',
  contracts: 'agent.procedure',
  sops: 'agent.procedure',
  'tool-usage': 'agent.procedure',
  methodology: 'agent.procedure',
  'analytical-methodology': 'agent.procedure',
  'domain-knowledge': 'agent.procedure',
  'data-sources': 'agent.procedure',
  'lessons-learned': 'agent.conclusion',
  conclusions: 'agent.conclusion',
  decisions: 'agent.conclusion',
  insights: 'agent.conclusion',
};

/** 渲染时的章节顺序：先三个 canonical（设计稿的 knowledge.md 形状），其余按字母。 */
const CANONICAL_ORDER = ['procedures', 'architecture', 'lessons-learned'];

export interface ParsedKnowledgeSection {
  /** 原始标题（逐字保留，含中文与连字符）。 */
  name: string;
  /** 谓词尾段（规范化后的 slug）。 */
  slug: string;
  body: string;
  /** true = 章节名不在声明的映射里，按 manual 落地（不猜）。 */
  manual: boolean;
  /** `_observations` 是观察缓冲区，由 observations.json 单独迁移，不从 md 走。 */
  skipped?: 'observations-buffer';
}

export interface ParsedKnowledge {
  /** `# Knowledge` 这类头部（含换行符之前的原文），原样保留以便 round-trip。 */
  preamble: string;
  sections: ParsedKnowledgeSection[];
}

/** 标题 -> slug：小写、空白折叠成 `-`、去掉谓词里非法的字符。 */
export function slugifyHeading(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}._-]/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return slug.length > 0 && /^[\p{L}\p{N}]/u.test(slug) ? slug : '';
}

/**
 * 解析 knowledge.md。
 *
 * 只认 `## ` 二级标题（`### ` 属于上一节的正文），所以嵌套小节不会被误解成新结论。
 */
export function parseKnowledgeMd(content: string): ParsedKnowledge {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const sections: ParsedKnowledgeSection[] = [];
  const preamble: string[] = [];
  let current: { name: string; body: string[] } | null = null;
  let seenHeading = false;

  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      seenHeading = true;
      if (current) sections.push(finishSection(current));
      current = { name: m[1]!, body: [] };
      continue;
    }
    if (current) current.body.push(line);
    else preamble.push(line);
  }
  if (current) sections.push(finishSection(current));
  if (!seenHeading) {
    // 没有二级标题的文件：整篇就是 preamble，一行结论也不产出（不猜）。
    return { preamble: content.replace(/\r\n/g, '\n').trimEnd(), sections: [] };
  }
  return { preamble: preamble.join('\n').trimEnd(), sections };

  function finishSection(s: { name: string; body: string[] }): ParsedKnowledgeSection {
    const body = s.body.join('\n').trim();
    if (/^_observations$/i.test(s.name)) {
      return { name: s.name, slug: '_observations', body, manual: false, skipped: 'observations-buffer' };
    }
    const mapped = SECTION_FAMILIES[s.name.toLowerCase()];
    const slug = slugifyHeading(s.name);
    return {
      name: s.name,
      slug: slug || 'unparsed',
      body,
      manual: mapped === undefined || slug === '',
    };
  }
}

/** 解析结果 -> 谓词名。manual 章节也落 agent.procedure（正文原样，标记在 source_refs）。 */
export function predicateForSection(section: ParsedKnowledgeSection): {
  predicate: string;
  manual: boolean;
} {
  const mapped = SECTION_FAMILIES[section.name.toLowerCase()];
  const family = mapped ?? 'agent.procedure';
  return { predicate: `${family}.${section.slug}`, manual: section.manual };
}

export interface KnowledgeClaimRow {
  predicate: string;
  value: string;
  createdAt: string;
  id?: string;
  /**
   * 原始章节标题（迁移时逐字保留在 source_refs 的 `manual:knowledge.md#<原名>`）。
   * 谓词尾段是 slug，不等于给人看的标题 —— 渲染优先生效此字段，保证 md 标题不因迁移而改写。
   */
  heading?: string;
}

const KNOWLEDGE_FAMILIES = ['agent.procedure.', 'agent.conclusion.'];

/**
 * 前言（`# Knowledge` 标题之后那段散文）的谓词名：`memory_update(_preamble)` 也走 facts，
 * 但渲染进文件头而不是一个 `## ` 章节 —— 一篇散文不是一个结论。
 */
export const KNOWLEDGE_PREAMBLE_PREDICATE = 'agent.procedure.__preamble';
/** 迁移时写入 source_refs 的原始标题标记前缀（`manual:knowledge.md#<原名>`）。 */
export const KNOWLEDGE_MANUAL_SOURCE_PREFIX = 'manual:knowledge.md#';
/** 前言的伪段名（读口按段名取前言时用；渲染时不会出现 `## __preamble`）。 */
export const KNOWLEDGE_PREAMBLE_SECTION_NAME = '__preamble';

function sectionOf(predicate: string): { family: string; name: string } | undefined {
  for (const family of KNOWLEDGE_FAMILIES) {
    if (predicate.startsWith(family)) return { family, name: predicate.slice(family.length) };
  }
  return undefined;
}

/**
 * 行 -> knowledge.md。**纯函数**：同样的输入逐字节同样的输出。
 *
 * 只投影 `agent.procedure.*` / `agent.conclusion.*`（设计稿 §5.6.3）；
 * state 不参与过滤 —— 目录（[CLAIMS:]）才过滤 draft，导出物是 agent 自己的文件。
 */
export function renderKnowledgeMd(claims: readonly KnowledgeClaimRow[], preamble = '# Knowledge'): string {
  const bySection = new Map<string, string[]>();
  const ordered = [...claims]
    .filter(c => sectionOf(c.predicate) !== undefined)
    .sort((a, b) => (a.createdAt === b.createdAt ? (a.id ?? '').localeCompare(b.id ?? '') : a.createdAt.localeCompare(b.createdAt)));
  for (const claim of ordered) {
    if (claim.predicate === KNOWLEDGE_PREAMBLE_PREDICATE) continue; // 前言单列，不渲染成章节
    const sec = sectionOf(claim.predicate)!;
    // 原始标题优先：slug 只是谓词尾段，不是给人看的标题（见 `heading`）。
    const name = claim.heading && claim.heading.trim().length > 0 ? claim.heading.trim() : sec.name;
    if (!bySection.has(name)) bySection.set(name, []);
    const body = typeof claim.value === 'string' ? claim.value : JSON.stringify(claim.value);
    bySection.get(name)!.push(body.trim());
  }

  const names = [...bySection.keys()].sort((a, b) => {
    const ai = CANONICAL_ORDER.indexOf(a);
    const bi = CANONICAL_ORDER.indexOf(b);
    if (ai !== -1 || bi !== -1) {
      if (ai === -1) return 1;
      if (bi === -1) return -1;
      return ai - bi;
    }
    return a.localeCompare(b);
  });

  let out = preamble.trimEnd().length > 0 ? `${preamble.trimEnd()}\n` : '';
  for (const name of names) {
    const body = bySection.get(name)!.filter(b => b.length > 0).join('\n\n');
    // 空正文 = 删除墓碑（supersede 为空的段）：不渲染只剩标题的空章节。
    // 空正文行不入渲染。注意：**这不是删除机制** —— 删除是墓碑事件（retract：
    // state=superseded + deletedAt），已在 `queryActive(activeOnly)` 的 state/谓词
    // 过滤之外。这里的空正文 skip 只是防御「历史上真写进了一条空段」。
    if (body.length === 0) continue;
    out += `\n## ${name}\n\n${body}\n`;
  }
  return out;
}

/** 供 diff 用的规范化：去行尾空白、折叠 3+ 空行、去首尾空行。 */
export function normalizeKnowledgeMd(content: string): string {
  return content
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(l => l.replace(/[ \t]+$/u, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ─────────────────────────────────────────────────────────────────────────────
// 派生视图装配（D1 主体）：facts 行 -> knowledge.md 文本
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 文件头横幅：明硬 knowledge.md 是 facts 的**派生视图**，手改会被下一次渲染覆盖。
 * 用 HTML 注释而非 `##` 标题 —— 注释落在 preamble 里，不会被解析成一条结论。
 *
 * 语言随输出语言（`MemoryOutputLang`，见 output-locale.ts）：只有 `zh` 用中文，
 * 其余（选中的 UI 语言非中文 / 未知）一律英文（issue #598）。
 */
export const KNOWLEDGE_VIEW_BANNERS: Readonly<Record<MemoryOutputLang, string>> = {
  en: '<!-- This file is derived from facts (agent.procedure.* / agent.conclusion.*). Do not edit by hand: write facts instead — this file is overwritten on the next render. -->',
  zh: '<!-- 本文件由 facts 派生（agent.procedure.* / agent.conclusion.*），勿手改：改动请写 facts，本文件下次渲染会被覆盖。 -->',
};

/**
 * 默认横幅 = 英文副本（中性默认）。名字保留是为了消费方零改动；语言现在由
 * `knowledgeViewBanner(lang)` / `buildKnowledgeViewPreamble(lang)` 决定 —— 纯渲染器
 * 只认调用方给的 `lang`，绝不自己读宿主 locale（同输入 ⇒ 同字节）。
 */
export const KNOWLEDGE_VIEW_BANNER = KNOWLEDGE_VIEW_BANNERS.en;

/** 某输出语言下的派生横幅（未知语言回退英文）。 */
export function knowledgeViewBanner(lang: MemoryOutputLang = 'en'): string {
  return KNOWLEDGE_VIEW_BANNERS[lang] ?? KNOWLEDGE_VIEW_BANNERS.en;
}

/** 供 renderKnowledgeMd 使用的 preamble：`# Knowledge` 标题 + 本地化派生横幅。 */
export function buildKnowledgeViewPreamble(lang: MemoryOutputLang = 'en'): string {
  return `# Knowledge\n\n${knowledgeViewBanner(lang)}`;
}

/**
 * facts 行 -> knowledge.md 文本（视图①，**纯函数**：只读 facts，从不读文件）。
 *
 * 「knowledge.md 从存储降为派生视图」的可执行形式：手改 md 不影响输出（下次渲染
 * 即覆盖）；直接改 facts，再把本函数输出写回文件，视图即更新。
 *
 * `states` 必须显式 `['active','draft']`：导出口要包含未被第二核验的 draft 段
 * （目录 [CLAIMS:] 才过滤 draft），漏传会静默丢段。limit 与迁移脚本同口径。
 */
/**
 * facts 读口的最小结构 —— 只依赖 `queryActive`，真实 `SqliteFactService` 天然满足。
 * 返回值收窄到子集，所以本模块不反向依赖任何具体实现。
 */
export interface KnowledgeFactsReader {
  queryActive(query: FactQuery): Array<{
    predicate: string;
    value: unknown;
    createdAt: string;
    id: string;
    /** 证据指针；迁移写入 `manual:knowledge.md#<原名>`，渲染用它还原原始标题。 */
    sourceRefs?: string[];
  }>;
}

export interface KnowledgeViewOptions {
  subjectId: string;
  preamble?: string;
  /** 生成内容（横幅等）的输出语言；缺省 `'en'`（纯函数默认，不读宿主 locale）。 */
  lang?: MemoryOutputLang;
}

export function buildKnowledgeViewFromFacts(
  facts: KnowledgeFactsReader,
  opts: KnowledgeViewOptions,
): string {
  return buildKnowledgeViewWithIds(facts, opts).content;
}

/**
 * 渲染结果 + **真正被渲染进 prompt 的 fact id**（第 6 步 B3）。
 *
 * id 不是给人看的：视图①`## Your Knowledge` 若不能回传自己渲染了哪些结论，它的拉取计数
 * 就只能恒为 0 —— 一个被卡面命名为「注入视图」却永远没有读者的空档。装配点拿这份 id 记
 * 「本回合被注入」。（空正文 = 删除墓碑，渲染器跳过，故不计数。）
 */
export interface KnowledgeViewBuild {
  content: string;
  /** 参与渲染且正文非空的 fact id（含前言行）。 */
  factIds: string[];
}

export function buildKnowledgeViewWithIds(
  facts: KnowledgeFactsReader,
  opts: KnowledgeViewOptions,
): KnowledgeViewBuild {
  const rows: KnowledgeClaimRow[] = [];
  const factIds: string[] = [];
  let preambleExtra = '';
  let preambleAt = '';
  for (const family of KNOWLEDGE_FAMILIES) {
    const found = facts.queryActive({
      subjectKind: 'agent',
      subjectId: opts.subjectId,
      predicatePrefix: family,
      states: ['active', 'draft'],
      limit: 1000,
    });
    for (const r of found) {
      const value = typeof r.value === 'string' ? r.value : JSON.stringify(r.value);
      if (r.predicate === KNOWLEDGE_PREAMBLE_PREDICATE) {
        // 前言也落 facts（写路径唯一），但渲染进文件头而不是 `## __preamble` 章节。
        if (!preambleAt || r.createdAt >= preambleAt) {
          preambleAt = r.createdAt;
          preambleExtra = value.trim();
          // 前言正文非空才算「渲染出去了」；墓碑（空正文）不计数。
          const at = factIds.indexOf(r.id);
          if (at >= 0) factIds.splice(at, 1);
          if (value.trim().length > 0) factIds.push(r.id);
        }
        continue;
      }
      // 空正文 = 删除墓碑，渲染器会跳过该段 ⇒ 没进 prompt，不算被拉取。
      if (value.trim().length > 0) factIds.push(r.id);
      const headingRef = (r.sourceRefs ?? []).find(ref => ref.startsWith(KNOWLEDGE_MANUAL_SOURCE_PREFIX));
      rows.push({
        predicate: r.predicate,
        value,
        createdAt: r.createdAt,
        id: r.id,
        ...(headingRef ? { heading: headingRef.slice(KNOWLEDGE_MANUAL_SOURCE_PREFIX.length) } : {}),
      });
    }
  }
  const lang = opts.lang ?? 'en';
  const preamble = opts.preamble
    ?? (preambleExtra.length > 0 ? `${buildKnowledgeViewPreamble(lang)}\n\n${preambleExtra}` : buildKnowledgeViewPreamble(lang));
  return { content: renderKnowledgeMd(rows, preamble), factIds };
}
