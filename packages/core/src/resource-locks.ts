/**
 * ResourceLockRegistry — 资源域互斥锁（并发处理的共享状态一致性基石）。
 *
 * ## 为什么需要它
 *
 * 并发模式下多个 worker 同时跑在同一个 Agent 实例里。实体亲和锁（mailbox
 * `entityKeyOf`）已经保证「同一任务/需求/会话/用户」不会被两个 worker 同时处理，
 * 但**跨实体共享资源**仍然可能被并发写：文件系统、记忆文件、笔记本、全局配置。
 *
 * 早期实现用「一把 Agent 级全局写锁」串行化所有写工具 —— 正确但过于粗暴：
 * 一个 worker 跑 `shell_execute` 时，其他 worker 连 `task_update` 都写不了，
 * 并发收益被抹平。
 *
 * 本模块把它升级为**资源域（domain）锁**：
 *
 * | 域 | 语义 | 例子 |
 * |---|---|---|
 * | `'*'` | 全局独占 —— 与**任何**请求冲突 | `package_install` / `hub_install` / `process` |
 * | `'shell-session'` + `sub` | 同一持久 shell 进程互斥（物理串行），不同进程并行 | `shell_execute`（按执行上下文细分） |
 * | `'fs'` + `sub` | 同一文件互斥，不同文件并行 | `file_write {path}`、`apply_patch`、shell 静态写目标 |
 * | `'memory'` / `'notebook'` / … | 单体资源互斥 | `memory_save` |
 * | `'task'` + `sub` | 同一实体互斥，不同实体并行 | `task_update {task_id}` |
 *
 * ## 关键性质
 *
 * 1. **可重入**：同一调用链（AsyncLocalStorage 维度）重复申请已持有的域会立即放行，
 *    避免工具内部嵌套调用同域写工具造成自死锁；但同一 worker 的**并行**工具调用
 *    （`Promise.all`）不共享该上下文，因此仍会被正确串行化。
 * 2. **无死锁**：多域申请按域名字典序排序后依次获取（全局一致的加锁顺序）。
 * 3. **域内 FIFO**：同一域的等待者严格先到先得，不会饥饿；域之间互不阻塞
 *    （跨域无队头阻塞）。
 * 4. **失败安全**：未分类的写工具落到 `'*'`，宁可串行不可竞态。
 *
 * 已知取舍：`'*'` 请求在已被其他域占用时需等待，期间其他域仍可继续获取
 * （非写者优先），理论上 `'*'` 可能被短暂推迟。
 *
 * 历史教训（2026-11-22）：shell_execute / apply_patch / background_exec 曾登记为
 * `'*'` 且持锁覆盖整个命令执行期。「每次持锁都很短」的假设对 shell 不成立 ——
 * 一个 worker `sleep 210` 等 CI，冻结了全 agent 所有写工具（session rename 等锁
 * 151.9s、git diff 等锁 148.6s，真实执行仅 10ms/93ms）。互斥必须按**实际触及的
 * 资源** keyed：shell 现在取 shell-session 锁 + 静态写目标 fs 锁（见 agent.ts
 * resourceLocksFor 特判），不再以「能力未知」为由独占一切。
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/** 全局独占域：与任何其他请求冲突。 */
export const GLOBAL_LOCK_DOMAIN = '*';

/**
 * 一次加锁请求。
 *
 * `sub` 是域内的细分键（如文件绝对路径、task id）。
 * - 带 `sub` 的请求之间：`sub` 相同 → 冲突；不同 → 不冲突（可并行）。
 * - 不带 `sub` 的请求 = 整个域独占：与该域内任何请求冲突。
 */
export interface LockRequest {
  domain: string;
  sub?: string;
}

/** 两个请求是否互相冲突。 */
export function locksConflict(a: LockRequest, b: LockRequest): boolean {
  if (a.domain === GLOBAL_LOCK_DOMAIN || b.domain === GLOBAL_LOCK_DOMAIN) return true;
  if (a.domain !== b.domain) return false;
  if (a.sub === undefined || b.sub === undefined) return true;
  return a.sub === b.sub;
}

/** 稳定的域键（用于 ALS 重入判定与排序）。 */
function lockKey(req: LockRequest): string {
  return req.sub === undefined ? req.domain : `${req.domain}\u0000${req.sub}`;
}

interface Waiter {
  req: LockRequest;
  resolve: () => void;
}

/** 当前调用链已持有的一把锁。 */
interface HeldLock {
  req: LockRequest;
  /**
   * 该锁所属的临界区是否已退出。
   *
   * 关键：ALS（`heldLocksStore`）会把「持有锁」的上下文**传播给在临界区内创建、
   * 但存活期超出临界区的异步资源**——子进程的 `'exit'/'close'` 监听器、`setTimeout`
   * 回调、流事件等。这些资源在被创建（spawn/注册）时捕获了当时的锁上下文，即便
   * `withLocks` 早已在 `finally` 里释放了注册表锁，那批资源的回调**仍带着这份
   * 上下文运行**。若把这种「已退出临界区、却被烘进长生命周期资源」的锁当作仍被持有，
   * 则它后来触发的**无关续体**（例如后台进程完成回调 → mailbox → 一个 turn → 工具
   * 循环）会误报 `LockNestingConflictError`（`held '*'` vs `requested 'task'`）——
   * 表现为「锁被永久持有、跨 turn 不释放」。
   *
   * 因此「本链持有某锁」只应在**其临界区仍在执行时**为真。`release` 时置 `true`，
   * 冲突/可重入判定只看未释放者。
   */
  released: boolean;
}

/** 当前调用链已持有的锁（可重入判定 + 嵌套冲突检测）。 */
interface HeldLocks {
  held: HeldLock[];
}

const heldLocksStore = new AsyncLocalStorage<HeldLocks>();

/**
 * Capture/re-enter the caller's held-lock context for a nested gateway call from
 * the same turn (e.g. shell_execute → markus tool call). Without this, a tool
 * call from the gateway would forget which locks the parent tool call already
 * owns and could queue behind itself on a conflicting resource domain.
 */
export function captureHeldLocksContext(): unknown {
  return heldLocksStore.getStore();
}

export function runWithHeldLocksContext<T>(context: unknown, fn: () => T): T {
  return context ? heldLocksStore.run(context as HeldLocks, fn) : fn();
}

/**
 * 链内嵌套冲突：同一调用链已持有域 X，又申请与之冲突的域 Y。
 *
 * 这在旧实现里会**永久挂起**（`pump` 把调用链自己的锁也算作冲突，于是等自己）。
 * 现在改为**快速失败**：抛出明确错误而不是静默死锁 —— 因为「放行」会削弱
 * `'*'` 的独占语义（另一条链已持有的锁不会被回滚），而错误可以让开发者
 * 立刻看到「工具内部不要嵌套调用冲突域」，是比挂起更安全、更可诊断的行为。
 */
export class LockNestingConflictError extends Error {
  constructor(readonly held: LockRequest, readonly requested: LockRequest) {
    super(
      `Lock nesting conflict: this call chain already holds ${held.domain}`
      + `${held.sub ? `:${held.sub}` : ''} and requested ${requested.domain}`
      + `${requested.sub ? `:${requested.sub}` : ''}, which conflicts with it. `
      + 'A tool must not nest a conflicting write-lock acquisition — this would self-deadlock. '
      + 'Fix: call this tool directly at the top level (from the terminal / agent loop), '
      + 'instead of nested inside a shell_execute call chain.',
    );
    this.name = 'LockNestingConflictError';
  }
}

export class ResourceLockRegistry {
  /** domain → 该域的 FIFO 等待队列。 */
  private readonly queues = new Map<string, Waiter[]>();
  /** 当前已被授予、尚未释放的请求。 */
  private readonly active: LockRequest[] = [];

  /**
   * 依次获取一组锁，执行 `fn`，然后逆序释放。
   * 请求按域键排序获取，保证全局一致的加锁顺序（无死锁）。
   *
   * 同一 worker 的两个并行工具调用（`Promise.all`）各自是独立的顶层
   * `withLocks` → 各自独立的 ALS 上下文 → 仍被正确串行化；而工具内部**串行**
   * 嵌套调用同域写工具会继承上下文 → 可重入放行。
   */
  async withLocks<T>(requests: readonly LockRequest[], fn: () => Promise<T>): Promise<T> {
    const sorted = dedupeRequests(requests).sort((a, b) => (lockKey(a) < lockKey(b) ? -1 : lockKey(a) > lockKey(b) ? 1 : 0));
    return this.acquireChain(sorted, 0, fn);
  }

  /** 单域便捷形式。 */
  withLock<T>(request: LockRequest, fn: () => Promise<T>): Promise<T> {
    return this.withLocks([request], fn);
  }

  /** 当前已被持有的请求（观测/测试用）。 */
  snapshotHeld(): LockRequest[] {
    return [...this.active];
  }

  private async acquireChain<T>(
    requests: readonly LockRequest[],
    index: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (index >= requests.length) return fn();

    const req = requests[index];
    const key = lockKey(req);
    const outer = heldLocksStore.getStore();

    // 可重入：本调用链**仍持有**（临界区未退出）同域同细分键 → 直接进入下一层。
    if (outer?.held.some(h => !h.released && lockKey(h.req) === key)) {
      return this.acquireChain(requests, index + 1, fn);
    }
    // 嵌套冲突：本链**仍持有**与之冲突、且临界区未退出的锁。放行会削弱独占语义，
    // 挂起会自死锁 —— 因此快速失败（见 LockNestingConflictError 的说明）。
    // 只认「未释放」的持有：被 ALS 泄漏到存活期更长的异步资源上的旧锁（其临界区
    // 早已退出）不得参与判定，否则无关的后续工作会误报冲突。
    const conflicting = outer?.held.find(h => !h.released && locksConflict(h.req, req));
    if (conflicting) throw new LockNestingConflictError(conflicting.req, req);

    await this.acquireOne(req);
    const holder: HeldLock = { req, released: false };
    const nextHeld: HeldLocks = { held: [...(outer?.held ?? []), holder] };
    try {
      return await heldLocksStore.run(nextHeld, () => this.acquireChain(requests, index + 1, fn));
    } finally {
      this.releaseOne(req);
      // 临界区退出 —— 标记为已释放。此后任何仍携带本上下文的存活资源（见 HeldLock
      // 说明）在判定时都会跳过它，不再误报「本链仍持有」。
      holder.released = true;
    }
  }

  private acquireOne(req: LockRequest): Promise<void> {
    return new Promise<void>(resolve => {
      const queue = this.queues.get(req.domain);
      const waiter: Waiter = { req, resolve };
      if (queue) queue.push(waiter);
      else this.queues.set(req.domain, [waiter]);
      this.pump();
    });
  }

  private releaseOne(req: LockRequest): void {
    const idx = this.active.findIndex(a => a.domain === req.domain && a.sub === req.sub);
    if (idx >= 0) this.active.splice(idx, 1);
    this.pump();
  }

  /**
   * 冲突感知的授予循环：授予队列里第一个**不与当前持有集合冲突**的请求。
   * 不按域队头硬等：同域不同子键（例如 `fs:/dev/null` 与 `fs:/tmp/x`）
   * 本来就能并行，若一个等待 `/dev/null` 的调用堵住队头，会反过来挡住
   * 持有 `/dev/null`、正在申请 `/tmp/x` 的调用，形成经典的同域队头死锁。
   * 因此只在「冲突语义」上排队，不把不冲突的子键绑成 FIFO 队。同类锁仍保持
   * 先来先得（扫描顺序就是入队顺序）。域间互不阻塞。
   *
   * 自死锁已由 `acquireChain` 的嵌套冲突检测（快速失败）排除，因此这里
   * 可以安全地按「真实持有集合」判冲突，不需要链标识豁免。
   */
  private pump(): void {
    const emptied: string[] = [];
    let progress = true;
    while (progress) {
      progress = false;
      for (const [domain, queue] of this.queues) {
        if (queue.length === 0) {
          emptied.push(domain);
          continue;
        }
        // Do not let a waiter for one subkey block unrelated subkeys in the
        // same domain (e.g. /dev/null vs /tmp/x). Choose the first grantable
        // waiter; waiters that DO conflict with it keep their relative order.
        const index = queue.findIndex(waiter =>
          !this.active.some(held => locksConflict(held, waiter.req)));
        if (index === -1) continue;
        const [waiter] = queue.splice(index, 1);
        if (queue.length === 0) emptied.push(domain);
        this.active.push(waiter.req);
        // 先登记再唤醒：被唤醒的 fn 可能在微任务里立即再次申请锁。
        waiter.resolve();
        progress = true;
      }
    }
    for (const domain of emptied) this.queues.delete(domain);
  }
}

function dedupeRequests(requests: readonly LockRequest[]): LockRequest[] {
  const seen = new Set<string>();
  const out: LockRequest[] = [];
  for (const req of requests) {
    const key = lockKey(req);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(req);
  }
  return out;
}
