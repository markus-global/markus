/**
 * knowledge.md 派生视图落盘 —— 兼容出口（D1 主体）。
 *
 * 实现已下沉到 `@markus/core/memory/knowledge-refresh.ts`：落盘必须与**唯一写原语**同包，
 * 否则「写之前先渲染」只是调用方纪律，不是结构事实（上一轮 `writeFileSync` + `renameSync`
 * 在这里自起一套写路径，正是被打回的原因）。本文件不持有实现，也不持有任何 fs 写。
 */
export {
  createKnowledgeViewProvider,
  refreshKnowledgeView,
  type RefreshKnowledgeViewResult,
} from '@markus/core';
