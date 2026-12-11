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
import { buildKnowledgeViewFromFacts, type KnowledgeFactsReader } from './knowledge-view.js';
import { knowledgePath, writeKnowledgeViewAt } from './taxonomy.js';
import { isKnowledgeMigrationDone } from './knowledge-facts.js';

export interface RefreshKnowledgeViewResult {
  content: string;
  bytes: number;
  changed: boolean;
}

/**
 * 从 facts 重新渲染并原子覆盖 knowledge.md。
 *
 * `changed=false` 表示磁盘内容已与 facts 真值一致（无需改写，也不丢信息）；
 * 手改造成的任何差异都会使 `changed=true` 并被覆盖 —— 这是派生视图的正常行为。
 */
export function refreshKnowledgeView(
  facts: KnowledgeFactsReader,
  opts: { subjectId: string; filePath: string; preamble?: string },
): RefreshKnowledgeViewResult {
  const content = buildKnowledgeViewFromFacts(facts, opts);
  const prev = existsSync(opts.filePath) ? readFileSync(opts.filePath, 'utf8') : '';
  const changed = prev !== content;
  if (changed) writeKnowledgeViewAt(opts.filePath, content);
  return { content, bytes: Buffer.byteLength(content, 'utf8'), changed };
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
    return refreshKnowledgeView(opts.facts, {
      subjectId: opts.subjectId,
      filePath,
      preamble: opts.preamble,
    }).content;
  };
}
