/**
 * 测试专用 facts 端口 —— 让夹具**建模生产**，而不是建模「端口缺失」。
 *
 * T5 把 `TaskService.assertCompletionEvidence` 改成 fail-closed：facts 端口未接时
 * `task_submit_review` 直接拒绝（见 task-service.ts 的注释）。生产里 `APIServer.setStorage()`
 * 一定把 `storage.factService` 接进 TaskService，所以「端口缺失」在生产是一条**不存在的状态**。
 * 单元测试若仍靠「不接端口」去提交评审，测的就不是生产行为——它测的是那个已经被关掉的洞。
 *
 * `permissiveFacts()` 因此对**被查询的那个谓词**回一条 active 事实，让这些用例继续测它们
 * 真正想测的东西（状态机 / 扇出 / 结算 / cron / 交付物）。
 *
 * 想验「端口未接必须拒绝」的用例**不要**用它——它们应当保持 `new TaskService()` 不接端口，
 * 并断言 rejects（见 fact-verifier-and-hooks.test.ts 的 fail-closed 契约用例）。
 */
import type { FactService, FactQuery } from '@markus/core';

/**
 * 一个「永远证据齐备」的 FactService 桩。
 *
 * 只实现 `queryActive`：按调用方给的 `predicate`（缺省 `task.completion_evidence`）回一条
 * 形状正确的事实。**逐谓词 echo 而不是固定返回同一行**——否则一个只该回答
 * completion_evidence 的桩会顺带让 `task.rejection_reason` 的闸也假绿。
 */
export function permissiveFacts(): FactService {
  return {
    queryActive: (query: FactQuery = {}) => [
      {
        id: `fact_fixture_${query.predicate ?? 'any'}`,
        subjectKind: query.subjectKind ?? 'task',
        subjectId: query.subjectId ?? '*',
        predicate: query.predicate ?? 'task.completion_evidence',
        value: { summary: 'fixture evidence', evidence_refs: ['test:fixture'] },
      },
    ],
  } as unknown as FactService;
}

/** 给一个 TaskService 接上行为等价于生产的 facts 端口。 */
export function withPermissiveFacts<T extends { setFactService(s: FactService | null | undefined): void }>(ts: T): T {
  ts.setFactService(permissiveFacts());
  return ts;
}
