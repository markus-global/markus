/**
 * 周期性回读：在「某个过程还在进行」期间按固定间隔重拉一次数据。
 *
 * 存在的理由（Owner 2026-12-10：「Agent 提问时底部横幅不及时出现，要退出聊天页
 * 再进来才看到」）：
 * `hitl-service.requestApproval()` 新建提问时**只发一条 notification**，且
 * `targetUserId: opts.targetUserId ?? 'all'` —— 缺省发给 `'all'`，这个浏览器收不到；
 * 而前端订阅的 `approval:requested` 服务端**从未发出过**（只有终态的
 * `approval:resolved`）。也就是说「有了新提问」这件事根本没有可靠的推送通道，
 * 横幅只能等页面重新挂载时的全量拉取 —— 正好就是用户描述的现象。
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
