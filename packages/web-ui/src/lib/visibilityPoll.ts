/**
 * 「可见才跑」的轮询调度 —— 全站唯一实现（W14 / SM-5）。
 *
 * 背景：同一个 Team 页曾有两代轮询治理水位。
 *  - 60s 会话对账自己实现了 hidden→stop / visible→**先立刻对账再续**；
 *  - 30s 花名册（refreshAgents）与 60s 团队（refreshTeams）只受页面级 `isActive`
 *    门控，后台标签页仍在请求（移动端后台耗电，服务端被无声打点）。
 *
 * 现在三条轮询都从 `startVisibilityInterval` 取调度，策略只写一次：
 *  1. 挂载时**仅当文档可见**才注册定时器（隐藏时等 visibilitychange）；
 *  2. `document.hidden` → clearInterval；
 *  3. 重新可见 → 先跑一次（后台期间的事件可能已丢，必须收敛而不是干等一个周期）再续；
 *  4. 返回的 cleanup 同时清定时器与监听。
 *
 * 调用方仍自己决定「挂载时是否立刻跑一次」（对账与花名册都需要，且它们原本就在
 * 隐藏态也跑一次），因此本函数在启动时**不**额外执行，避免一个挂载点发两次请求。
 * 守卫见 `visibilityPoll.test.ts`（行为 + 源码断言：Team.tsx 无第二处 hidden 门控）。
 */
export function startVisibilityInterval(run: () => void, intervalMs: number): () => void {
  let timer: ReturnType<typeof setInterval> | null = null;

  const start = () => {
    if (timer !== null) return;
    timer = setInterval(run, intervalMs);
  };
  const stop = () => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };
  const onVisibility = () => {
    if (document.hidden) {
      stop();
      return;
    }
    run();
    start();
  };

  document.addEventListener('visibilitychange', onVisibility);
  if (!document.hidden) start();

  return () => {
    stop();
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
