# 2026-12-26 · 终端 exec 在输出环形缓冲满后空等 timeout

## 现象

2026-12-26 14:52:18 CST（06:52:18Z）模型在已有右侧终端
`term_my41avxt_b4s1m` 里执行 `electron-builder --mac dmg --arm64`。dmg 文件在
14:52:43 已生成，终端 buffer 尾部也已经出现 `EXIT=0` 和 shell prompt，但
`terminal__exec_terminal` 一直没有返回，直到 `timeout_ms` 15 分钟后才超时。

## 根因

`packages/desktop/src/embedded-terminal.ts` 的 `execEmbeddedTerminal()` 用
`slot.buffer.length` 判断有没有新输出、并把它当作切片的起点：

```
const markerStart = slot.buffer.length;
...
const len = slot.buffer.length;
if ((quiet && len > markerStart) || timedOut || slot.exited) ...
output: slot.buffer.slice(markerStart)
```

但 `slot.buffer` 是上限 `MAX_BUFFER_CHARS = 256_000` 的环形缓冲。这个终端
此前已积累到 256000 字符（检查时 `bufferLen = 256000`），之后命令输出虽不断
写入，但再 append 后会立即截回 256000，`len > markerStart` 永远为 false。
于是：
- 20s 的 quiet 条件永远不成立；
- 命令已 `EXIT=0`，但工具一直等到 900000ms 的硬超时；
- 而且即便等到超时，`buffer.slice(markerStart)` 也会因为 marker 等于末尾而丢输出。

这不是 12-25 的锁死锁，锁表里当时没有等待者（只有 `tool:terminal__exec_terminal` 的占位锁）。

## 修复

- `Slot` 新增单调的 `totalOutputChars`，`appendBuffer()` 每收到一块 data 就增加
  `data.length`，不受环形裁剪影响。
- `execEmbeddedTerminal()` 改用 `startSeq = slot.totalOutputChars` 判断是否
  有新输出；新增纯函数 `terminalOutputSince(buffer, totalOutputChars, startSeq)`
  从上限缓冲里正确截出本次命令产生的尾段。
- 新增 `packages/desktop/src/terminal-output.test.ts` 覆盖缓冲已满仍能拿到输出。

## 恢复

当前运行的 Markus 仍持有旧循环；到 `timeout_ms` 会返回 `[timeout after 900000ms]`。
重启并部署新构建后，满了的终端不会再假超时。修复后的行为是：命令产生任意新输出后，
20s 安静期到就返回。
