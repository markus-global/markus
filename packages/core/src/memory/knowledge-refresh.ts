/**
 * knowledge.md 派生视图的**唯一**落盘装配（D1 主体）。
 *
 * `knowledge-view.ts` 是纯格式（parse / render）与 facts→md 的装配；本文件是它**唯一**的
 * 文件落盘点，也是唯一能到达「底层写原语」的调用方：渲染与落盘同包，"写之前先渲染"不再
 * 靠调用方自觉。
 *
 * 总是从 facts 重新渲染并覆盖 —— 手改 md 会被下一次刷新盖掉，
 * 「文件是派生视图、不是事实源」由此在代码上成立（AC2①②）。
 *
 * 单一写者纪律：本模块只把**已渲染好的文本**写到被指定的路径，不决定内容；
 * 内容永远来自 `buildKnowledgeViewFromFacts`（读 facts）。所以同一份知识只有一个
 * 事实源（facts 表），knowledge.md 只是它的投影。
 */
import { existsSync, readFileSync } from 'node:fs';
import { createLogger } from '@markus/shared';
import { buildKnowledgeViewWithIds, parseKnowledgeMd, type KnowledgeFactsReader } from './knowledge-view.js';
import { knowledgePath, writeKnowledgeViewAt } from './taxonomy.js';
import { isKnowledgeMigrationDone } from './knowledge-facts.js';
import {
  resolveOutputLangSource,
  type MemoryOutputLang,
  type MemoryOutputLangSource,
} from './output-locale.js';

const log = createLogger('knowledge-refresh');

export interface RefreshKnowledgeViewResult {
  content: string;
  bytes: number;
  changed: boolean;
  /**
   * 本回合**真正被渲染进 prompt** 的 fact id（第 6 步 B3）。
   * 装配点用它记「视图①被注入」—— `[]` 表示这次没有从 facts 渲染出任何结论
   * （迁移未完成 / 走了磁盘回退 / fail-closed 拒绝覆盖），那就不该记拉取。
   */
  factIds: string[];
}

/** 已 warn 过的路径（每进程一次，只压日志量，不改行为）。 */
const warnedPaths = new Set<string>();

/**
 * 统计 md 里「有正文的章节」数量：跳过 `_observations`（解析器标 skipped 的缓冲段），
 * 空正文（删除墓碑）不计。用于区分「渲染出空视图」与「磁盘仍有真实正文」。
 */
function countSectionsWithBody(md: string): number {
  return parseKnowledgeMd(md).sections.filter(
    s => s.skipped === undefined && s.body.trim().length > 0,
  ).length;
}

/**
 * 从 facts 重新渲染并原子覆盖 knowledge.md。
 *
 * `changed=false` 表示磁盘内容已与 facts 真值一致（无需改写，也不丢信息）；
 * 手改造成的任何差异都会使 `changed=true` 并被覆盖 —— 这是派生视图的正常行为。
 */
export function refreshKnowledgeView(
  facts: KnowledgeFactsReader,
  opts: { subjectId: string; filePath: string; preamble?: string; lang?: MemoryOutputLang },
): RefreshKnowledgeViewResult {
  const built = buildKnowledgeViewWithIds(facts, opts);
  const content = built.content;
  const prev = existsSync(opts.filePath) ? readFileSync(opts.filePath, 'utf8') : '';

  // ── 铁条（fail-closed，marker 之后同样适用）──────────────────────────────
  // 迁移 marker 已落、但 facts 存储丢失/重置（DB 还原、facts 行被清）时，
  // `migrateKnowledgeFromMarkdown` 会 early-return（alreadyMigrated），**不会自愈**；
  // 若此时无条件覆盖，磁盘上唯一一份存量正文就被清空且永远拿不回来。
  // 判据：渲染出 0 段正文、而磁盘现有文件有 ≥1 段正文 ⇒ 绝不覆盖，返回磁盘原文并 warn 一次。
  // 合法删空（用户确实删光所有段）不会命中：那条路径走写口，落盘后磁盘本就 0 段。
  const renderedBodies = countSectionsWithBody(content);
  const diskBodies = countSectionsWithBody(prev);
  if (renderedBodies === 0 && diskBodies >= 1) {
    if (!warnedPaths.has(opts.filePath)) {
      warnedPaths.add(opts.filePath);
      log.warn(
        (opts.lang ?? 'en') === 'zh'
          ? `[knowledge-view] 渲染出 0 段正文，但 ${opts.filePath} 有 ${diskBodies} 段存量正文；` +
            '疑似 facts 存储丢失/重置（marker 还在但 facts 空），已拒绝覆盖以保住唯一副本。' +
            '请核对 facts 表并重新导入。'
          : `[knowledge-view] rendered 0 sections with body, but ${opts.filePath} still has ${diskBodies}; ` +
            'facts store looks lost/reset (marker present, facts empty) — refusing to overwrite to keep the only copy. ' +
            'Check the facts table and re-import.',
      );
    }
    // 走了磁盘回退：这回合**没有**从 facts 渲染出结论 ⇒ 不记拉取（记了就是假注入）。
    return { content: prev, bytes: Buffer.byteLength(prev, 'utf8'), changed: false, factIds: [] };
  }

  const changed = prev !== content;
  if (changed) writeKnowledgeViewAt(opts.filePath, content);
  return { content, bytes: Buffer.byteLength(content, 'utf8'), changed, factIds: built.factIds };
}

/**
 * 汇入 `ContextEngine` 的注入源（**生产路径**，D1 返工项 1）。
 *
 * 每次 prompt 装配都先刷新视图（`refreshKnowledgeView`），再把**同一份**渲染结果返回给
 * `## Your Knowledge` 注入器 —— 注入侧读的就是 facts 的视图，不是磁盘上的自由文本。
 * 于是：改 facts ⇒ 注入内容随之变化；手改 md ⇒ 下一回合即被覆盖。
 *
 * 失败面：facts 读或写抛错时不吞异常，由调用方（context-engine）回退到磁盘副本，
 * 回退路径不静默（见 `setKnowledgeViewProvider` 的注释）。
 */
export function createKnowledgeViewProvider(opts: {
  facts: KnowledgeFactsReader;
  subjectId: string;
  dataDir: string;
  preamble?: string;
  /** Generated-output language; a thunk is read per render (Settings can change mid-run). */
  lang?: MemoryOutputLangSource;
  /**
   * 本回合真正被渲染进 prompt 的 fact id（第 6 步 B3）。**唯一调用方是装配点**
   * （`agent-manager` 的 `recordInjection`）—— 视图①如果没人记账，它就是一个
   * 被命名却没有读者的空档。磁盘回退 / 迁移未完成时不回调（那不算 facts 注入）。
   */
  onRendered?: (factIds: string[]) => void;
}): () => string {
  return () => {
    const filePath = knowledgePath(opts.dataDir);
    // 返工 b（P0）：**未完成 md → facts 一次性导入的 agent，facts 可能是空的**。
    // 此时渲染并覆盖 = 清空存量 knowledge.md；所以迁移前只读磁盘、绝不写。
    // 迁移由 store 层 `migrateKnowledgeToFacts()`（agent-manager 装配点）负责，幂等。
    if (!isKnowledgeMigrationDone(opts.dataDir)) {
      try {
        return existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
      } catch {
        return '';
      }
    }
    const result = refreshKnowledgeView(opts.facts, {
      subjectId: opts.subjectId,
      filePath,
      preamble: opts.preamble,
      lang: resolveOutputLangSource(opts.lang),
    });
    if (result.factIds.length > 0) opts.onRendered?.(result.factIds);
    return result.content;
  };
}
