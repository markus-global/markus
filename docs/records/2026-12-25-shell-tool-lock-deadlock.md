# 2026-12-25 · shell_execute 的 `/dev/null` 锁队列死锁

## 现象

- `llm-logs/2026-12-25.jsonl` 最新一次调用是 11:15:58Z 的 `shell_execute` 批次；之后没有下一次 LLM 调用，但模型本身没有报错。
- 更早从 10:38:29Z 起，调用 `goal_create` 带 `task_id` 的批次开始长时间不返回；用户「取消」后重试、换 `session_id: diag-new`、调用 `session compact` 等继续出现卡住或取消。
- 用户反馈「超时功能没正常工作」：多次 `shell_execute` 的 `timeout_ms`（30s/60s）没有按时返回。

## 现场

用 Node inspector 读取卡住的 Agent 的 `ResourceLockRegistry`：

```
active = [{ domain: 'fs', sub: '/dev/null' }]
queues.fs = [
  fs:/dev/null,        ← B：排在最前的等待者，被 active 阻塞
  fs:/tmp/sub2.txt,    ← A：同一批的另一个请求，排在 B 后面
  ...更多 fs:/dev/null
]
```

## 根因

10:38:29Z 模型一次返回两条并发 `shell_execute`：

- A 的命令同时有 `2>/dev/null` 和 `> /tmp/sub2.txt`，锁请求排序为
  `fs:/dev/null` → `fs:/tmp/sub2.txt` → `shell-session:...`；
- B 的命令也有 `2>/dev/null`，锁请求为 `fs:/dev/null` → `shell-session:...`。

A 先拿到 `fs:/dev/null`。B 随后排进 `fs` 队列的第一个位置等待同一个
`/dev/null`。A 继续申请 `fs:/tmp/sub2.txt` 时，只能排到 B 后面；而
`ResourceLockRegistry.pump()` 当时只检查每个域的队头，队头 B 与 active 的
`/dev/null` 冲突，所以 A 的 `/tmp/sub2.txt` 永远拿不到。A 持有 `/dev/null`
等待 `/tmp/sub2.txt`，B 等待 A 的 `/dev/null` —— 形成同域队头阻塞死锁。
所有之后带 `2>/dev/null` 的 shell_execute 都排在队尾。

`withToolWriteLock()` 在进入 shell handler 之前就等待锁；`ManagedSession.execute()`
的 `timeout_ms` 计时器是在拿到锁后才创建的，所以调用永远没走到设置计时器这一步。

## 修复

- `packages/core/src/resource-locks.ts`：`pump()` 不再只检查域队头；选队列中
  第一个不与当前 active 冲突的请求授予，不冲突的子键不被冲突队头挡住。同类锁仍
  按入队顺序。
- `packages/core/src/agent.ts`：`shellCommandLocks()` 不再为 `/dev/null`（以及
  Windows `NUL`）创建 fs 锁 —— 它是丢弃槽，不是共享资源。普通 `2>/dev/null`
  不会再变成跨 shell_execute 的共享锁。
- 回归测试：
  - `resource-locks.test.ts`：同域 `/dev/null` 等待者不得阻塞 `/tmp/x`；
  - `lock-resource-keys.test.ts`：`2>/dev/null` 不产生 fs 锁，真实写目标仍锁。

## 恢复

锁队列在进程内存中。已卡住的 Markus 进程需要重启才能清掉旧队列；新代码装好后再次
发生同类并发不会再进入这个死锁。
