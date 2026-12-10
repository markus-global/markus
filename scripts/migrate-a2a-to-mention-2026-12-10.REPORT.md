# A2A → mention 迁移/回滚 实测报告（2026-12-10）

真库：`~/.markus/data.db`（13,300,940,800 B，实测 a2a_message=628 / mention=23）
副本：`/tmp/t12-mig-41246.db`（`cp` 真库 + `-wal` + `-shm`，因该库是活库，WAL 含已提交页）
沙箱 home：`/tmp/t12-mig-home`

## 交付物

| 文件 | 说明 |
|---|---|
| `scripts/migrate-a2a-to-mention-2026-12-10.mjs` | 正向：`a2a_message` → `mention`（246 行） |
| `scripts/rollback-a2a-to-mention-2026-12-10.mjs` | 回滚：`mention` → `a2a_message`（244 行） |

两个脚本都自带安全闸（读 env、`path.resolve`、`fs.realpathSync`），不满足即 `console.error` 说明原因 + `process.exit(2)`。

## 实测读数

### 1. 副本基线
```
sqlite3 -readonly /tmp/t12-mig-41246.db \
  "select 'a2a_message='||count(*) ... where source_type='a2a_message';
   select 'mention='||count(*) ... where source_type='mention';"
→ a2a_message=628   mention=23
```

### 2. 正向
```
MARKUS_HOME=/tmp/t12-mig-home node scripts/migrate-a2a-to-mention-2026-12-10.mjs --db /tmp/t12-mig-41246.db
→ {"changedRows":628,"before":{"a2a_message":628,"mention":23},"after":{"a2a_message":0,"mention":651},
   "journalWritten":true} exit=0
```
changedRows(628) == 原 a2a_message(628) ✓；事后 a2a_message=0 ✓；mention=23+628=651 ✓

### 3. 回滚（同一副本）
```
MARKUS_HOME=/tmp/t12-mig-home node scripts/rollback-a2a-to-mention-2026-12-10.mjs --db /tmp/t12-mig-41246.db
→ {"mode":"journal-scoped","changedRows":628,"journalIds":628,
   "before":{"a2a_message":0,"mention":651},"after":{"mention":23,"a2a_message":628}} exit=0
```
a2a_message 回到 628 ✓，mention 回到 23 ✓

### 4. 幂等（正向→回滚 各再跑一遍 + 连续两次正向）
| 跑法 | changedRows | 结果计数 |
|---|---|---|
| FORWARD #2 | 628 | 0 / 651 |
| ROLLBACK #2 | 628 | 628 / 23 |
| FORWARD #3 | 628 | 0 / 651 |
| FORWARD #4（紧跟 #3，空跑） | **0** | 0 / 651（`journalWritten:false`，不覆盖日志） |
| ROLLBACK #3 | 628 | 628 / 23 |

重复跑不报错、不回退状态，全部 exit=0。

### 5. 反证：安全闸真的拦得住（全部 exit=2，一个字节没写）
| # | 命令 | exit | 拒绝原因 |
|---|---|---|---|
| A | `MARKUS_HOME=~/.markus … --db /tmp/副本`（migrate） | 2 | MARKUS_HOME points at the LIVE Markus home |
| A2 | 同上（rollback） | 2 | 同上（rollback 版文案） |
| B | `MARKUS_HOME=~ … --db /tmp/副本` | 2 | MARKUS_HOME is the bare user home |
| C | `MARKUS_HOME=/tmp/… --db ~/.markus/data.db`（migrate） | 2 | refusing to write a database inside the LIVE Markus home |
| C2 | 同上（rollback） | 2 | 同上 |
| D | `MARKUS_HOME` 未设置（走默认 db 路径） | 2 | MARKUS_HOME is not set |
| E | `--db /tmp/t12-link.db` → symlink 指向真库 | 2 | realpath 后落在 LIVE home，拒绝 |

额外：`--db` 与真库 dev+inode 相同（硬链接/软链）也拒绝（同 E 路径已覆盖 symlink）。

### 6. 真库未被改的证据
```
T0: a2a=628  mention=23  mtime=2026-12-10T17:50:48 size=13300940800 ino=150080003
T1: a2a=628  mention=23  mtime=2026-12-10T17:50:48 size=13300940800 ino=150080003
```
所有反证跑完后 size / mtime / inode 三项完全一致，`source_type` 计数未变 —— 闸门在 `new DatabaseSync()` 之前就 `exit(2)`，真库从未被打开写。

## 实施中发现的一个真问题（已修正，重要）

按字面「回滚 = 把 mention 全改回 a2a_message」实现时，回滚**不能**恢复原状：
副本上 mention 里混着 23 行"迁移前就是 mention"的历史行，单靠 `source_type` 无法区分。
实测该朴素版本：正向 628→0/651 后回滚，得到 **a2a_message=651、mention=0**（应为 628/23），
即凭空把 23 条正常 mention 伪造成 a2a 行。

修正：正向脚本在 UPDATE 之前把命中 id 快照写入
`$MARKUS_HOME/a2a-to-mention-2026-12-10.journal.json`（`{db, count, ids, ranAt}`），
回滚默认按 journal 精确回滚这批 id，并校验 journal 的 db 与目标库 realpath 一致
（不一致 exit 2）。没有 journal 时回滚**拒绝执行**（exit 3），
必须显式 `--all-mentions` 才做全量粗暴反转（已注明那不是状态还原）。
实测 628/23 → 0/651 → 628/23 精确往返，如上表。

## 退出码约定
- `0` 成功 / 幂等空跑
- `1` 运行期错误（缺表、sqlite 失败）
- `2` **安全闸拒绝**，未写入
- `3` 回滚缺少 journal 且未加 `--all-mentions`，未写入

## 遗留
- 副本 `/tmp/t12-mig-41246.db`（13 GB）+ `/tmp/t12-mig-home/` 仍在，复核后可删。
- 真库上尚未执行，仅 /tmp 副本验证。
