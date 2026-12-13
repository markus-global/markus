/**
 * 周期性回读：在「某个过程还在进行」期间按固定间隔重拉一次数据。
 *
 * 对审批横幅而言，这里现在是**断线兜底**，不是正常路径：服务端自
 * `approval:requested` v1（tsk_417600d61bc48b16c58266d1，2026-12-13）起在
 * pending 创建的那一刻即广播事件，前端增量插入横幅（0 周期请求）；调用方
 * 只在 socket 非 OPEN（断开 / 事件可能漏收）时传 active=true ——
 * 判定单点导出于 `lib/approvalRequested.ts` 的 `shouldPollForApprovalRequests`。
 *
 * 这里不造第二事实源：每次回读仍然拿服务端那一份。它只补一个**触发点**，并且
 * 有界：调用方传 active=false 就停；document 隐藏时跳过（省电/省流量），回到前台
 * 立刻补一次。
 */
import { useEffect, useRef } from 'react';

export function usePeriodicRefresh(active: boolean, refresh: () => void, intervalMs: number): void {
  const latest = useRef(refresh);
  latest.current = refresh;

  useEffect(() => {
    if (!active) return;
    const tick = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      latest.current();
    };
    const id = setInterval(tick, intervalMs);
    const onVisibility = () => {
      if (typeof document === 'undefined' || document.hidden) return;
      latest.current();
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(id);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active, intervalMs]);
}
