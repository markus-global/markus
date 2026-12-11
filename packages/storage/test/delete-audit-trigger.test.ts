/**
 * 行级删除留痕（2026-12-11 事故后加）。
 *
 * 事故：`requirements` 表被整表清空（11-08 备份 395 行 → 12-11 只剩 0 行），而
 * 428 个需求 id 仍被评论引用、355 个仍被任务引用。事后扫遍 64,776 条工具调用
 * 审计 + 三天 LLM 日志（12-09/10/11 共 3.2GB），**找不到任何一条删除执行记录**：
 * 应用侧删除路由只软取消，代码里的硬删除零调用点，而外部进程（手敲 sqlite3 /
 * 一次性脚本 / 库文件操作）删完什么都不留。结论——平台对「行被删除」零留痕。
 *
 * 本文件锁三件事：
 *   1. 直接 `DELETE FROM requirements` 会写一条 `row_deleted` 审计（含 id/status/title）；
 *   2. `tasks` 同理（含 requirementId，孤儿链一眼可见）；
 *   3. 触发器存在性可查（sqlite_master），不是靠代码纪律。
 *
 * 判据：删掉 ROW_DELETE_AUDIT_SQL 的 exec 行 → 全红。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openSqlite, closeSqlite } from '../src/sqlite-storage.js';

type Db = ReturnType<typeof openSqlite>;

let tempDir: string;
let db: Db;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-delete-audit-'));
  db = openSqlite(join(tempDir, 'data.db'));
  // requirements.org_id 有 FK 指向 organizations —— 先把组织行建出来。
  db.prepare(
    `INSERT INTO organizations (id, name, owner_id) VALUES ('default', 'My Organization', 'user_owner')`,
  ).run();
});

afterEach(() => {
  closeSqlite(db);
  rmSync(tempDir, { recursive: true, force: true });
});

function insertRequirement(d: Db, id: string): void {
  d.prepare(
    `INSERT INTO requirements (id, org_id, project_id, title, description, status, priority,
                               source, created_by, created_at, updated_at, tags)
     VALUES (?, 'default', 'proj_1', ?, '', 'in_progress', 'high', 'user', 'user_owner',
             datetime('now'), datetime('now'), '[]')`,
  ).run(id, `需求 ${id}`);
}

describe('requirements 删除留痕', () => {
  it('谁删、删了哪条、当时状态 —— 都进 audit_logs', () => {
    insertRequirement(db, 'req_del_1');

    db.prepare(`DELETE FROM requirements WHERE id = ?`).run('req_del_1');

    const rows = db
      .prepare(`SELECT event_type, details, metadata FROM audit_logs WHERE event_type = 'row_deleted'`)
      .all() as Array<{ event_type: string; details: string; metadata: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details).toBe('requirements:req_del_1');
    const meta = JSON.parse(rows[0]!.metadata) as Record<string, unknown>;
    expect(meta['table']).toBe('requirements');
    expect(meta['id']).toBe('req_del_1');
    expect(meta['status']).toBe('in_progress');
    expect(meta['projectId']).toBe('proj_1');
  });

  it('批量清空（整表 DELETE）会逐行留痕 —— 这正是 12-11 那次没有的东西', () => {
    insertRequirement(db, 'req_bulk_1');
    insertRequirement(db, 'req_bulk_2');

    db.prepare(`DELETE FROM requirements`).run();

    const n = (db
      .prepare(`SELECT count(*) AS n FROM audit_logs WHERE event_type = 'row_deleted'`)
      .get() as { n: number }).n;
    expect(n).toBe(2);
  });
});

describe('tasks 删除留痕（带 requirementId，孤儿链可见）', () => {
  function insertAgent(d: Db, id: string): void {
    d.prepare(
      `INSERT OR IGNORE INTO agents (id, name, org_id, role_id, role_name)
       VALUES (?, ?, 'default', 'role-worker', 'Worker')`,
    ).run(id, `agent ${id}`);
  }

  it('删任务时记下它挂在哪个需求下', () => {
    insertRequirement(db, 'req_parent');
    insertAgent(db, 'agt_test');
    insertAgent(db, 'agt_reviewer');
    db.prepare(
      `INSERT INTO tasks (id, org_id, title, description, status, priority, created_by,
                          assigned_agent_id, reviewer_agent_id, requirement_id, created_at, updated_at)
       VALUES ('tsk_del_1', 'default', '卡片', '', 'pending', 'medium', 'user_owner',
               'agt_test', 'agt_reviewer', 'req_parent', datetime('now'), datetime('now'))`,
    ).run();

    db.prepare(`DELETE FROM tasks WHERE id = ?`).run('tsk_del_1');

    const row = db
      .prepare(`SELECT details, metadata FROM audit_logs WHERE details = 'tasks:tsk_del_1'`)
      .get() as { details: string; metadata: string } | undefined;
    expect(row).toBeDefined();
    const meta = JSON.parse(row!.metadata) as Record<string, unknown>;
    expect(meta['table']).toBe('tasks');
    expect(meta['requirementId']).toBe('req_parent');
  });

  it('两个触发器都真的建出来了（结构可查，不靠纪律）', () => {
    const names = (db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`)
      .all() as Array<{ name: string }>).map(r => r.name);
    expect(names).toContain('requirements_delete_audit');
    expect(names).toContain('tasks_delete_audit');
  });
});
