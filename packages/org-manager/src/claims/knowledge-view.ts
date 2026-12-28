/**
 * knowledge.md 视图格式 —— 兼容出口（D1 主体）。
 *
 * 定义已下沉到 `@markus/core` 的 `memory/knowledge-view.ts`：渲染器必须与**唯一落盘写者**
 * （core 的 knowledge 原语）同包，否则「写之前先渲染」只能靠调用方自觉，"一个事实一个写者"
 * 在磁盘层退化成约定。本文件只为 org-manager 内的既有 import 路径与 index 导出保留同名入口，
 * **不持有任何实现** —— 一份定义，多处只读。
 */
export {
  KNOWLEDGE_VIEW_BANNER,
  KNOWLEDGE_VIEW_BANNERS,
  knowledgeViewBanner,
  buildKnowledgeViewFromFacts,
  buildKnowledgeViewPreamble,
  normalizeKnowledgeMd,
  parseKnowledgeMd,
  predicateForSection,
  renderKnowledgeMd,
  slugifyHeading,
  type KnowledgeClaimRow,
  type KnowledgeFactsReader,
  type KnowledgeViewOptions,
  type MemoryOutputLang,
  type ParsedKnowledge,
  type ParsedKnowledgeSection,
} from '@markus/core';
