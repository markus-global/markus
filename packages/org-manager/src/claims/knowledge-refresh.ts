/**
 * knowledge.md 派生视图的落盘装配（D1 主体）。
 *
 * `knowledge-view.ts` 是纯格式（parse/render）与 facts→md 的装配；这里是它**唯一**的
 * 文件落盘点。总是从 facts 重新渲染并覆盖 —— 手改 md 会被下一次刷新盖掉，
 * 「文件是派生视图、不是事实源」由此在代码上成立（AC2①②）。
 *
 * 单一写者纪律：本函数只把**已渲染好的文本**写到被指定的路径，不决定内容；
 * 内容永远来自 `buildKnowledgeViewFromFacts`（读 facts）。所以同一份知识只有一个
 * 事实源（facts 表），knowledge.md 只是它的投影。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildKnowledgeViewFromFacts, type KnowledgeFactsReader } from './knowledge-view.js';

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
  if (changed) {
    mkdirSync(dirname(opts.filePath), { recursive: true });
    const tmp = `${opts.filePath}.tmp`;
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, opts.filePath);
  }
  return { content, bytes: Buffer.byteLength(content, 'utf8'), changed };
}
