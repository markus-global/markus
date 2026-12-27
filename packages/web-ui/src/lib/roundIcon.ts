/**
 * 工作轮次标题行的状态图标判据 —— 纯函数，可测。
 *
 * Owner 12-27：被打断进入评审的轮次在 task_logs 里记的是 `cancelled`，
 * 旧映射把它画成 ⊘（ban），用户读成「被取消」——实际语义是「移交评审」。
 * 判据：某轮评审会话在本轮末条日志之后 1 分钟内排队
 * （queuedAt >= lastAt - 60s）⇒ 箭头（→评审），否则才是 ban。
 */

export type RoundIconKind = 'check-circle' | 'x-circle' | 'ban' | 'arrow-right' | 'refresh';

/** 容忍时钟/写入抖动：评审排队时刻与轮次末条日志相差 1 分钟内仍视为「移交」。 */
const REVIEW_HANDOFF_TOLERANCE_MS = 60_000;



export function roundIconKind(
  status: string,
  lastAt: string | null | undefined,
  reviewQueuedAts: readonly (string | null | undefined)[],
): RoundIconKind {
  if (status === 'completed' || status === 'execution_finished') return 'check-circle';
  if (status === 'failed') return 'x-circle';
  if (status === 'cancelled') {
    if (lastAt != null) {
      const end = new Date(lastAt).getTime();
      if (!Number.isNaN(end)) {
        // 判据是**紧邻**：排队时刻落在本轮结束前后 1 分钟容忍窗内。
        // 只设下界不行 —— 一小时后才排队的评审属于之后的轮次，不是本轮移交。
        const handedOff = reviewQueuedAts.some(q => {
          if (q == null) return false;
          const t = new Date(q).getTime();
          return !Number.isNaN(t) && t >= end - REVIEW_HANDOFF_TOLERANCE_MS && t <= end + REVIEW_HANDOFF_TOLERANCE_MS;
        });
        if (handedOff) return 'arrow-right';
      }
    }
    return 'ban';
  }
  return 'refresh';
}