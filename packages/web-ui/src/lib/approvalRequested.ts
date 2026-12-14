/**
 * `approval:requested` v1 契约的前端接线纯函数 —— 无 React、可单测。
 *
 * 契约冻结自后端制品（不靠猜测接线）：
 *   · `packages/org-manager/test/fixtures/approval-requested-v1.sample.json`
 *   · `docs/api/guides/websocket.md` §Contract: approval-requested v1
 *
 * 口径：`payload.approval` 与 `GET /api/approvals` 的 `approvals[]` 条目**逐字段
 * 相同**（后端 `hitl-service.rowToApproval` 整对象回显），`status` 在该事件里恒为
 * `'pending'`；可选字段（expiresAt / options / allowFreeform / questions /
 * approverUserIds / targetUserId）只在 set 时出现 —— 按契约类型化为 optional，
 * 但**不用 optional chaining 兜字段**：解析只做一次断言 + id 存在性校验，
 * 缺 id 就是契约没定完，回解析为 null，不在前端编默认值（R1）。
 */
import type { ApprovalInfo } from '../api.ts';
import { isToolExecutionApproval, ownerOf, selectToolApprovals, type ToolApprovalScope } from './toolApproval.ts';

/** 事件里 `approval` 的归属判定与全量拉取路径（`refreshUserInputs`）共用同一谓词。 */
export function isUserInputApproval(a: ApprovalInfo): boolean {
  return a.status === 'pending' && Array.isArray(a.questions) && a.questions.length > 0;
}

/**
 * 解析 `WSEvent.payload`（`Record<string, unknown>`）为契约里的 approval。
 * 唯一的类型断言点；`approval.id` 缺失即非法事件（契约说 id 恒存在）。
 */
export function parseApprovalRequested(payload: Record<string, unknown>): ApprovalInfo | null {
  const { approval } = payload as { approval?: ApprovalInfo };
  if (!approval || typeof approval.id !== 'string' || approval.id.length === 0) return null;
  return approval;
}

/** 按 id 去重的增量插入：同一条 approval 重复到达只保留一条（幂等）。 */
export function insertApprovalById<T extends { id: string }>(list: readonly T[], item: T): T[] {
  return list.some(x => x.id === item.id) ? [...list] : [...list, item];
}

export interface ApprovalBannerUpdaters {
  /** 函数式 setState 更新器：user-input 提问横幅列表。 */
  userInput: (prev: ApprovalInfo[]) => ApprovalInfo[];
  /** 函数式 setState 更新器：工具执行审批横幅列表（复用 selectToolApprovals 的过滤与排序）。 */
  tool: (prev: ApprovalInfo[]) => ApprovalInfo[];
}

/**
 * 一条 `approval:requested` 事件落到两个横幅列表上的更新器。
 * 分类与全量路径逐字对齐：questions 非空 → user-input 列表；工具执行审批 →
 * tool 列表（经 selectToolApprovals 过滤 + 会话优先排序）；其余（结构化
 * options 审批）两个列表都不进 —— 由工作台消费。别的 Agent 的提问不进这条聊天。
 */
export function approvalRequestedUpdaters(approval: ApprovalInfo, scope: ToolApprovalScope): ApprovalBannerUpdaters {
  const mine = ownerOf(approval) === scope.agentId;
  return {
    userInput: (prev) =>
      mine && isUserInputApproval(approval) ? insertApprovalById(prev, approval) : prev,
    tool: (prev) =>
      mine && isToolExecutionApproval(approval)
        ? selectToolApprovals(insertApprovalById(prev, approval), scope)
        : prev,
  };
}

/**
 * 2.5s 周期回读是否该排定时器 —— 正常路径已是事件驱动（服务端创建 pending 即
 * 广播 `approval:requested`），回读只剩「WS 断开 / 事件漏收」兜底职责：
 * `wsOnline` 为 true 时 0 周期请求。其余条件与原全量路径一致（直聊、选中了
 * Agent、一轮进行中、非预览模式）。
 */
export function shouldPollForApprovalRequests(input: {
  previewMode: boolean;
  chatMode: string;
  hasSelectedAgent: boolean;
  sending: boolean;
  wsOnline: boolean;
}): boolean {
  return !input.previewMode
    && input.chatMode === 'direct'
    && input.hasSelectedAgent
    && input.sending
    && !input.wsOnline;
}