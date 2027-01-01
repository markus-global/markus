/**
 * SQLite storage backend — the sole persistence layer for Markus.
 *
 * Uses Node.js built-in `node:sqlite` (zero external dependencies).
 * All data is stored in a single SQLite file (default: ~/.markus/data.db).
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  createLogger, DEFAULT_HEARTBEAT_INTERVAL_MS, isStrictStateItem, isMarkusOrgAddress, parseAddress,
  normalizeSignalStatus, catchAllTargetOf,
  pickOrgSecretary, toStringArray,
  assertWorkUnitTransition,
  checkOrgSlug, MARKUS_MAIL_DOMAIN,
  resolveFactPredicate,
  CURRENT_FACT_ROW_PREDICATE,
  type AddressBindOutcome, type AddressResolution, type AddressRevokeOutcome,
  type MailAddressRef,
  type MailboxItemType, type MailboxPayload, type UserInputQuestion, type UserInputAnswer,
  type WorkUnitRecord, type WorkUnitStatus,
} from '@markus/shared';
import { StreamWriteBatcher } from './stream-write-batcher.js';
import { BlobStore, projectJsonForStorage, resolveJsonFromStorage } from './blob-store.js';
import { expandImageRefs } from './attachments-store.js';

type SqlParams = SQLInputValue[];

/**
 * 大字段外置阈值（字节）。
 *
 * 超过这个大小的 JSON 载荷写到内容寻址的文件里，行里只留
 * `{"$blob":"<sha256>","$bytes":N}`；读取时透明还原，所以上层与前端看到的
 * 数据形状完全不变。实测依据：metadata 占 `agent_activity_logs` 的 84%、
 * `task_logs` 的 86%、`chat_messages` 的 97%（含 base64 图片）。
 */
const BLOB_THRESHOLD_BYTES = 8 * 1024;

let _blobStore: BlobStore | null = null;

/** 唯一实例入口 —— 别在别处 new BlobStore() 指向别的根。 */
function blobStore(): BlobStore {
  if (!_blobStore) _blobStore = new BlobStore();
  return _blobStore;
}

/** 测试钩子：替换 blob 根目录（传 null 复位）。 */
export function setBlobStoreForTests(store: BlobStore | null): void {
  _blobStore = store;
}

/** 写方向：大 JSON 投影成指针。 */
function projectJson(json: string): string {
  return projectJsonForStorage(json, blobStore(), BLOB_THRESHOLD_BYTES);
}

/** 读方向：指针透明还原成原始 JSON。 */
function resolveJson(json: unknown): string {
  return resolveJsonFromStorage(json as string | null | undefined, blobStore());
}

const log = createLogger('sqlite-storage');

function generateId(prefix = ''): string {
  const uuid = randomUUID().replace(/-/g, '').slice(0, 16);
  return prefix ? `${prefix}_${uuid}` : uuid;
}

function now(): string {
  return new Date().toISOString();
}
function toJson(v: unknown): string {
  return JSON.stringify(v ?? null);
}
function fromJson<T = unknown>(v: string | null): T {
  if (!v) return null as T;
  // 透明还原：大字段外置后行里只留 {"$blob":...} 指针（见 blob-store.ts）。
  // 收口在唯一的解析入口，所以没有任何读路径需要知道"外置"这件事存在。
  return JSON.parse(resolveJson(v)) as T;
}
/**
 * Read a column whose contract is "a JSON-encoded string array".
 *
 * `fromJson<string[]>` is a cast, not a check: it returns whatever the payload
 * is. A row written by a sloppier writer (a quoted comma string, an object
 * wrapper) therefore left this layer as a `string`, and the first consumer that
 * called `.join()` on it threw during render — one bad tag row = blank page.
 * `toStringArray` decides the shape here, once, so every caller downstream can
 * keep assuming `string[]`.
 */
function arrayFromJson(v: string | null): string[] {
  if (!v) return [];
  try {
    return toStringArray(fromJson<unknown>(v));
  } catch {
    // Not JSON at all (hand-edited legacy row) — read it as the list it looks like.
    return toStringArray(v);
  }
}

/** Write a column whose contract is "a JSON-encoded string array" — see arrayFromJson. */
function arrayToJson(v: unknown): string {
  return JSON.stringify(toStringArray(v));
}

function toDate(v: string | null): Date | null {
  return v ? new Date(v) : null;
}

// ─── Schema creation ─────────────────────────────────────────────────────────

/**
 * R13-T2 · `ux_facts_active`「当前行」唯一索引的**旧谓词口径** —— 单一定义。
 *
 * 索引生命周期有两个口径，各自恰好一个定义（判据 ②：一个事实一个写者）：
 * · 本常量（bootstrap 口径）—— 仅供 SCHEMA_SQL 第一道 DDL、建索引护栏的判重、
 *   形状判定探针三处引用：旧库打开时 `deleted_at` 列还没被 ALTER 出来，这三处
 *   写不了新谓词。
 * · `CURRENT_FACT_ROW_PREDICATE`（predicates.ts）—— 最终口径。真索引的唯一写者 =
 *   `rebuildFactsActiveIndex`（列迁移之后的升级块）；sqlite_master 里读回的索引 SQL
 *   文本必须由该常量生成（facts-upgrade-compat.test.ts 锁定）。
 *
 * 三条选择性部分索引（ix_facts_subject / ix_facts_predicate / idx_facts_claim_scope）
 * 同样带旧谓词，但它们是选择性索引、不是「当前行」唯一性这个事实，保持手写。
 */
const LEGACY_FACT_ACTIVE_INDEX_PREDICATE = 'superseded_by IS NULL';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'free',
  max_agents INTEGER NOT NULL DEFAULT 5,
  manager_agent_id TEXT,
  settings TEXT DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- C10-A：注册表 slug。可空；唯一索引在迁移之后建。取值只有显式赋值
  -- （createOrg 与一次性 backfill 共用 registryOrgSlug），绝不从 name 推导。
  org_slug TEXT,
  -- C10-C：跨组织信任策略。默认 observe：未验证跨组织输入可投递可读，
  -- 不驱动自主动作。升 auto 的唯一写者 = OrganizationService.setCrossOrgPolicy
  -- （一次人批 + 一条 audit 行）；本列不在创建时手写。
  cross_org_policy TEXT NOT NULL DEFAULT 'observe',
  -- C10-F: the org-level external ingress policy. 'off' (default) refuses
  -- inbound at the single ingest point, 'observe' records without owing a turn,
  -- 'accept' owes a turn. Default is the safe state, because for an open-source
  -- product the default IS the configuration most installs run. The single
  -- writer is OrganizationService.setExternalIngress (human + audit row).
  external_ingress TEXT NOT NULL DEFAULT 'off',
  -- C10-D：组织的全局身份（markus.global 侧 org id）。NULL = 从未连接过 hub，
  -- 此时 org_slug 只是本地占位事实。唯一写者 = SqliteOrgRepo.bindHubOrg，
  -- 由登录时的对齐调用（幂等：同一 hub org 重复登录不产生第二次写入）。
  hub_org_id TEXT,
  hub_synced_at TEXT
);

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  description TEXT,
  manager_id TEXT,
  manager_type TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  team_id TEXT REFERENCES teams(id),
  role_id TEXT NOT NULL,
  role_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'offline',
  skills TEXT DEFAULT '[]',
  llm_config TEXT DEFAULT '{}',
  agent_role TEXT NOT NULL DEFAULT 'worker',
  heartbeat_interval_ms INTEGER NOT NULL DEFAULT 1800000,
  -- A5: 自主档位 'observe' | 'act'。DEFAULT 'act' 就是关键：加这列之前每个 agent
  -- 到心跳点都会自发巡逻，那正是 'act' —— 所以历史行读出来等价于旧行为，
  -- 不需要任何数据迁移，只需保证旧数据能被读出来。
  autonomy TEXT NOT NULL DEFAULT 'act',
  container_id TEXT,
  tokens_used_today INTEGER NOT NULL DEFAULT 0,
  profile TEXT,
  last_heartbeat TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- D5 信任层级（2026-12-10）：probation/standard/trusted/senior。
  -- DEFAULT 'probation' 即正确语义：新 agent 从未交付过任何东西。历史行读出来等价于
  -- 加列前的行为，无需数据回填。唯一写者是 TrustService（经 updateTrustLevel），其余只读。
  trust_level TEXT NOT NULL DEFAULT 'probation',
  -- C10-A：邮件别名（预留列，H3）。可空 = 未设置；UNIQUE(org_id, agent_alias)
  -- 部分索引在迁移之后建。签发/撤销生命周期的写者归后续卡，本卡只建列与约束。
  agent_alias TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  priority TEXT NOT NULL DEFAULT 'medium',
  execution_mode TEXT,
  assigned_agent_id TEXT NOT NULL REFERENCES agents(id),
  reviewer_agent_id TEXT NOT NULL,
  reviewer_type TEXT DEFAULT 'agent',
  execution_round INTEGER NOT NULL DEFAULT 1,
  subtasks TEXT DEFAULT '[]',
  requirement_id TEXT,
  blocked_by TEXT DEFAULT '[]',
  blocked_reason TEXT,
  workflow_run_id TEXT,
  workflow_step_id TEXT,
  result TEXT,
  deliverables TEXT,
  notes TEXT DEFAULT '[]',
  project_id TEXT,
  created_by TEXT,
  updated_by TEXT,
  started_at TEXT,
  completed_at TEXT,
  task_type TEXT NOT NULL DEFAULT 'standard',
  schedule_config TEXT,
  open_question TEXT,
  decisions TEXT DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- 何时进入「当前状态」。updated_at 会被任何编辑刷新，不能用来衡量「等了多久」；
  -- 这个列只在真实状态转移时推进。NULL 仅出现在本列引入前的旧行（迁移时由 updated_at 回填）。
  status_changed_at TEXT,
  due_at TEXT,
  -- D5（2026-12-10）：建卡时由政策 + 信任层级解析出的审批档位（auto/manager/human）。
  -- 它是**一个已做出的决定**，不是可重算的派生值：政策与信任层级之后都会变，若在审批时
  -- 重算，同一张卡的「谁有权批」会随环境漂移。写入点唯一：createTask。
  approval_tier TEXT
);

CREATE TABLE IF NOT EXISTS chat_sessions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT,
  title TEXT,
  is_main INTEGER NOT NULL DEFAULT 0,
  metadata TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_message_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_agent ON chat_sessions(agent_id, last_message_at);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  metadata TEXT,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, created_at);

CREATE TABLE IF NOT EXISTS channel_messages (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_type TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  text TEXT NOT NULL,
  mentions TEXT NOT NULL DEFAULT '[]',
  metadata TEXT DEFAULT '{}',
  reply_to_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_channel_messages_channel ON channel_messages(channel, created_at);

CREATE TABLE IF NOT EXISTS task_logs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  type TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  metadata TEXT DEFAULT '{}',
  -- C9-B：这一行日志属于哪一轮执行（可空；调用方用 WORK_UNIT_REF.task 给出）。
  work_unit_ref TEXT,
  execution_round INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_task_logs_task ON task_logs(task_id, seq);

CREATE TABLE IF NOT EXISTS task_comments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_type TEXT NOT NULL,
  content TEXT NOT NULL,
  attachments TEXT DEFAULT '[]',
  mentions TEXT DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_task_comments_task ON task_comments(task_id, created_at);

CREATE TABLE IF NOT EXISTS requirement_comments (
  id TEXT PRIMARY KEY,
  requirement_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_type TEXT NOT NULL,
  content TEXT NOT NULL,
  attachments TEXT DEFAULT '[]',
  mentions TEXT DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_requirement_comments_req ON requirement_comments(requirement_id, created_at);

CREATE TABLE IF NOT EXISTS requirements (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  project_id TEXT,
  -- 里程碑（可选）：一个需求至多属于一个里程碑，且该里程碑必须属于本需求的 project_id。
  -- 旧库靠 migrations 里的 ALTER 补这一列；新库直接在 DDL 里拥有。
  milestone_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  priority TEXT NOT NULL DEFAULT 'medium',
  source TEXT NOT NULL DEFAULT 'user',
  created_by TEXT NOT NULL,
  approved_by TEXT,
  approved_at TEXT,
  rejected_reason TEXT,
  rejected_by TEXT,
  blocked_reason TEXT,
  tags TEXT DEFAULT '[]',
  -- D2（2026-12-10）：完成判据必须在**创建时**写下 —— 「完成」是对判据的裁决，没有判据
  -- 就没有可裁决的对象。新库直接拥有该列；旧库由 migrations 补列（历史行 NULL，不回填：
  -- 给旧需求编一条判据等于伪造事实）。
  completion_criteria TEXT,
  -- D2：受理人（人 / agent），必须 ≠ created_by；缺失时由组织 manager 兜底（服务层解析）。
  -- 旧库由 migrations 补列，历史行 NULL = 尚未指定。
  acceptor TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_requirements_org ON requirements(org_id);
CREATE INDEX IF NOT EXISTS idx_requirements_project ON requirements(project_id);
CREATE INDEX IF NOT EXISTS idx_requirements_status ON requirements(status);
-- 注意：requirements(milestone_id) 的索引**不在这里**。旧库在这一步还没有该列，
-- 写进 SCHEMA_SQL 会让「打开旧库」直接 no such column。它建在 migrations 之后的索引块里。

-- 里程碑（2026-11-28）：项目内的可选检查点，把需求分组，让项目按「阶段」读进度。
-- 两条刻意的结构决定（详见 docs/architecture/work-hierarchy.md）：
--   1) 不存状态、不存计数 —— 完成度由需求状态派生（MilestoneService.progressOf 是唯一口径），
--      存一列 progress 就是第二个事实源，需求一改状态它就过期。
--   2) project_id 必填 —— 里程碑不能脱离项目存在；需求只能引用「自己项目」的里程碑。
CREATE TABLE IF NOT EXISTS milestones (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  -- ISO 日期（YYYY-MM-DD）；NULL = 没有截止日。里程碑是检查点，不是带时刻的 deadline。
  due_date TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_milestones_project ON milestones(project_id);
CREATE INDEX IF NOT EXISTS idx_milestones_org ON milestones(org_id);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  repositories TEXT DEFAULT '[]',
  team_ids TEXT DEFAULT '[]',
  governance_policy TEXT,
  archive_policy TEXT,
  report_schedule TEXT,
  onboarding_config TEXT,
  knowledge_base_paths TEXT DEFAULT '[]',
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_projects_org ON projects(org_id);

CREATE TABLE IF NOT EXISTS deliverables (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL DEFAULT 'file',
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  reference TEXT NOT NULL DEFAULT '',
  format TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  source TEXT NOT NULL DEFAULT 'agent',
  knowledge_root TEXT,
  content TEXT,
  task_id TEXT,
  agent_id TEXT,
  project_id TEXT,
  requirement_id TEXT,
  diff_stats TEXT,
  test_results TEXT,
  artifact_type TEXT,
  artifact_data TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  hub_share_id TEXT,
  share_status TEXT,
  share_url TEXT,
  share_visibility TEXT,
  share_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_deliverables_project ON deliverables(project_id);
CREATE INDEX IF NOT EXISTS idx_deliverables_agent ON deliverables(agent_id);
CREATE INDEX IF NOT EXISTS idx_deliverables_task ON deliverables(task_id);
CREATE INDEX IF NOT EXISTS idx_deliverables_status ON deliverables(status);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  email TEXT UNIQUE,
  role TEXT NOT NULL DEFAULT 'member',
  team_id TEXT,
  password_hash TEXT,
  invite_token TEXT,
  invite_expires_at TEXT,
  preferences TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS external_agent_registrations (
  external_agent_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  markus_agent_id TEXT,
  capabilities TEXT DEFAULT '[]',
  platform TEXT,
  platform_config TEXT,
  agent_card_url TEXT,
  openclaw_config TEXT,
  connected INTEGER NOT NULL DEFAULT 0,
  last_heartbeat TEXT,
  registered_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (external_agent_id, org_id)
);

CREATE TABLE IF NOT EXISTS agent_activities (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  mailbox_item_id TEXT,
  type TEXT NOT NULL,
  label TEXT NOT NULL,
  task_id TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  -- C9-B：这一行属于哪一轮（可空）。老行为 NULL = 早于身份链（cut 7），不回填。
  work_unit_ref TEXT,
  total_tokens INTEGER DEFAULT 0,
  total_tools INTEGER DEFAULT 0,
  success INTEGER DEFAULT 1,
  summary TEXT DEFAULT '',
  keywords TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_activities_agent ON agent_activities(agent_id, started_at DESC);

CREATE TABLE IF NOT EXISTS agent_activity_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  activity_id TEXT NOT NULL REFERENCES agent_activities(id) ON DELETE CASCADE,
  -- C9-B：从所属 activity 继承，日志不可能属于与它不同的那轮工作。
  work_unit_ref TEXT,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  metadata TEXT DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_activity_logs_activity ON agent_activity_logs(activity_id, seq);

CREATE TABLE IF NOT EXISTS execution_stream_logs (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  type TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  metadata TEXT DEFAULT '{}',
  -- C9-B：这一条事件属于哪一轮（可空；调用方给的是它已持有的身份，不反推）。
  work_unit_ref TEXT,
  execution_round INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_exec_stream_source ON execution_stream_logs(source_type, source_id, seq);

CREATE TABLE IF NOT EXISTS mailbox_items (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  source_type TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 2,
  status TEXT NOT NULL DEFAULT 'queued',
  payload TEXT NOT NULL DEFAULT '{}',
  metadata TEXT DEFAULT '{}',
  queued_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  completed_at TEXT,
  deferred_until TEXT,
  merged_into TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  claimed_by TEXT,
  lease_until TEXT,
  dedup_key TEXT,
  -- 第六刀 C2：信封与投递状态（全部可空；旧行 NULL = 无信封，读路径 warn + fallback，不回填）
  envelope TEXT,
  work_unit_ref TEXT,
  signal_class TEXT,
  intent TEXT,
  message_id TEXT,
  -- 工作记录：实体键物化（旧库靠 migrations 里的 ALTER 补；新库在 DDL 里直接有）。
  -- 旧行为 NULL = 未回填，读路径回退到原解析。
  entity_kind TEXT,
  entity_id TEXT,
  drop_reason TEXT,
  bounce_target TEXT
);
CREATE INDEX IF NOT EXISTS idx_mailbox_agent_status ON mailbox_items(agent_id, status);

-- 附件元数据：图片/文件字节存在 ~/.markus/blobs/<sha>（内容寻址），这里只存索引。
-- 存在的意义：把 base64 从消息行里彻底赶出去，同时让读取侧能按 sha 找回 mime。
CREATE TABLE IF NOT EXISTS attachments (
  sha256 TEXT PRIMARY KEY,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  name TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 后台数据迁移的进度表：断点续跑的唯一事实源。
-- 与 PRAGMA user_version（结构版本）分工：结构版本是"建表加列"，这张表是"搬数据"。
CREATE TABLE IF NOT EXISTS data_migrations (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'pending',
  cursor INTEGER NOT NULL DEFAULT 0,
  processed INTEGER NOT NULL DEFAULT 0,
  total INTEGER,
  last_error TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mailbox_agent_queued ON mailbox_items(agent_id, priority, queued_at);
-- 工作记录分页：ORDER BY queued_at DESC LIMIT ? OFFSET ? 的支撑索引。
--
-- 缺它时实测查询计划是 SEARCH ... USING INDEX idx_mailbox_agent_source (agent_id=?)
-- 加 USE TEMP B-TREE FOR ORDER BY —— 也就是说每翻一页都要把该 agent 的全部行
-- （本机 24 万）拉进临时 B 树重排一次，越翻越慢。有了这个索引，SQLite 能沿索引
-- 顺序边扫边取，不需要临时排序。IF NOT EXISTS 同时覆盖新库与旧库升级。
CREATE INDEX IF NOT EXISTS idx_mailbox_agent_history ON mailbox_items(agent_id, queued_at DESC);
CREATE INDEX IF NOT EXISTS idx_mailbox_agent_source ON mailbox_items(agent_id, source_type);
-- 注意：不要把 entity_kind/entity_id 的索引写在这里。SCHEMA_SQL 在 migrations **之前**
-- 执行，而这两列是新库靠 DDL、旧库靠 ALTER 才有的 —— 写在这里会让旧库建索引时
-- 报「no such column」→ storage 初始化失败 → 启动报 storage not available。
-- 该索引在 migrations 跑完之后单独创建（见下方 idx_mailbox_entity）。

CREATE TABLE IF NOT EXISTS agent_decisions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  decision_type TEXT NOT NULL,
  mailbox_item_id TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT '{}',
  reasoning TEXT NOT NULL DEFAULT '',
  outcome TEXT,
  -- 这条决定发生在哪个工作单元里。与 mailbox_items.work_unit_ref 同一轴：
  -- 有了它才能反查「谁在哪个回合撤销了什么」。
  -- 可空且不回填：加列之前的 22.7 万行属于旧纪元，NULL 是诚实的「不知道」。
  work_unit_ref TEXT,
  -- 谁拍板的：model / heuristic / rule / user。缺了它，规则的不可逆动作
  -- 和模型深思后的判断在台账上长得一样，行为就不可解释。
  -- 可空：加列（2026-11-18）之前的旧纪元 NULL 是诚实的「不知道」。
  source TEXT,
  -- 平台规则推翻了同一让点里的前一个判断时，记下被推翻的那个类型。
  overrode TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_decisions_agent ON agent_decisions(agent_id, created_at);
CREATE INDEX IF NOT EXISTS idx_decisions_mailbox_item ON agent_decisions(mailbox_item_id);

CREATE TABLE IF NOT EXISTS user_notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal',
  read INTEGER NOT NULL DEFAULT 0,
  action_type TEXT NOT NULL DEFAULT 'none',
  action_target TEXT,
  metadata TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_user_notifications_user ON user_notifications(user_id, read, created_at DESC);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'custom',
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  details TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  requested_at TEXT NOT NULL DEFAULT (datetime('now')),
  responded_at TEXT,
  responded_by TEXT,
  response_comment TEXT,
  expires_at TEXT,
  options TEXT,
  allow_freeform INTEGER NOT NULL DEFAULT 0,
  selected_option TEXT,
  approver_user_ids TEXT,
  target_user_id TEXT,
  questions TEXT,
  answers TEXT,
  applied_at TEXT,
  applied_intent TEXT
);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, requested_at DESC);

CREATE TABLE IF NOT EXISTS group_chats (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  channel_key TEXT NOT NULL UNIQUE,
  creator_id TEXT NOT NULL,
  creator_name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS group_chat_members (
  group_chat_id TEXT NOT NULL REFERENCES group_chats(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL,
  member_type TEXT NOT NULL CHECK(member_type IN ('human', 'agent')),
  member_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  added_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (group_chat_id, member_id)
);
CREATE INDEX IF NOT EXISTS idx_group_chat_members_group ON group_chat_members(group_chat_id);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  agent_id TEXT,
  user_id TEXT,
  details TEXT,
  metadata TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_type ON audit_logs(event_type);
CREATE INDEX IF NOT EXISTS idx_audit_logs_agent ON audit_logs(agent_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_user ON audit_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at);

CREATE TABLE IF NOT EXISTS status_transitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  changed_by_id TEXT,
  changed_by_type TEXT NOT NULL DEFAULT 'system',
  changed_by_name TEXT,
  reason TEXT,
  blocked_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_st_entity ON status_transitions(entity_type, entity_id, created_at);

-- 第七刀 C7-A：WorkUnit —— 一条「活」的身份对象。
--
-- 注意：本段整体位于 SCHEMA_SQL 模板字面量内，注释里禁止出现反引号
-- （反引号会提前终止模板字符串，报错位置指向几十行之后，极难定位）。
--
-- 字段严格按执行计划 §2，不建 thread 表、不给 ContextSession 加 status：
-- 「这条活是谁、还在不在跑」只有一个权威答案，不引入第二个近似物。
--
-- ref 是幂等键（唯一索引兜底）：三个生产者（chat / task / a2a）只许用
-- shared 包的 WORK_UNIT_REF 生成它 —— 两套命名 = 同一个执行纪元长出
-- 两个 WU，之后谁也说不清哪条是它。
--
-- budget / used 沿用 iteration 语义（C7-A 只建列不解释，语义归 C7-B）；
-- parent_id 自引用，C7-A 恒为 NULL（父子委派是 C7-B 的行为变更）。
CREATE TABLE IF NOT EXISTS work_units (
  id            TEXT PRIMARY KEY,
  parent_id     TEXT REFERENCES work_units(id),
  ref           TEXT NOT NULL,
  agent_id      TEXT NOT NULL,
  address_ref   TEXT,
  task_id       TEXT,
  model         TEXT,
  status        TEXT NOT NULL,
  budget        INTEGER,
  used          INTEGER NOT NULL DEFAULT 0,
  claimed_by    TEXT,
  lease_until   TEXT,
  stop_reason   TEXT,
  result_ref    TEXT,
  context_ref   TEXT,
  archived_at   TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_work_units_ref ON work_units(ref);
CREATE INDEX IF NOT EXISTS idx_work_units_agent_status ON work_units(agent_id, status);
CREATE INDEX IF NOT EXISTS idx_work_units_parent ON work_units(parent_id);

-- 第九刀 C9-A：facts —— 结构化事实（「这件活证明了什么」）。
--
-- 一个事实由「主体 + 谓词 + 值」构成，并且必须带三件身份（work_unit_ref /
-- asserted_by / source_refs_json）：空值在这里是**错误**，不是默认值。
--
-- 不可改写：只允许 supersede（写 superseded_by / superseded_at），任何触碰
-- value_json / predicate / 主体 / 身份列的 UPDATE 由触发器 facts_no_rewrite 拒绝
-- —— 不依赖代码纪律。（触发器不在本模板内：SCHEMA_SQL 按分号切分执行，
-- BEGIN...END 里的分号会被切坏，故单独一段 FACTS_TRIGGERS_SQL。）
--
-- 一个 subject + predicate 同时只有一条 active（partial unique index 兜底）。
-- verification_json 存在断言行上：验证也是一种事实，但「谁验证的」不能成为
-- 同一个结论的第二个写者。
--
-- 注意：本段位于 SCHEMA_SQL 模板字面量内，注释里禁止出现反引号。
CREATE TABLE IF NOT EXISTS facts (
  id               TEXT PRIMARY KEY,
  subject_kind     TEXT NOT NULL,
  subject_id       TEXT NOT NULL,
  predicate        TEXT NOT NULL,
  value_json       TEXT NOT NULL,
  work_unit_ref    TEXT NOT NULL,
  asserted_by      TEXT NOT NULL,
  source_refs_json TEXT NOT NULL,
  verification_json TEXT,
  confidence       REAL NOT NULL DEFAULT 1.0,
  created_at       TEXT NOT NULL,
  superseded_by    TEXT REFERENCES facts(id),
  superseded_at    TEXT,
  -- T9 6a：结论表的五组策略列（scope_kind/scope_id 算一组）。
  -- 可空是**迁移形状**，不是写入形状：旧库靠 ALTER 补列，不可能在新 DDL 里用
  -- NOT NULL + DEFAULT 伪造语义（DEFAULT 'team' 会让忘填的写者静默变成 team）。
  -- 旧行由一次性回填写满；新行由插入守卫 facts_require_claim_columns 拒绝空值。
  scope_kind       TEXT CHECK (scope_kind IS NULL OR scope_kind IN ('agent','team','org')),
  scope_id         TEXT,
  visibility       TEXT CHECK (visibility IS NULL OR visibility IN ('private','team','org')),
  state            TEXT CHECK (state IS NULL OR state IN ('draft','active','superseded','expired')),
  ttl_ms           INTEGER CHECK (ttl_ms IS NULL OR ttl_ms >= 0),
  injection        TEXT CHECK (injection IS NULL OR injection IN ('index','pull','prereq','audit_only')),
  -- C 缺陷（2026-12-12）：删除是**墓碑事件**（deleted_at 时间戳），不是「supersede 成空正文」。
  -- 可空是迁移形状：旧行全 NULL ⇒ 与「未删除」逐行等价；新行只由 retract() 写。
  deleted_at       TEXT
);
-- 注：这里建的是旧谓词（不含 deleted_at）—— 旧库打开时该列还不存在，写进去会 no such column。
-- 真正的「当前行」唯一索引在 migrations 之后按库内实况幂等升级（见 openSqlite）。
CREATE UNIQUE INDEX IF NOT EXISTS ux_facts_active
  ON facts(subject_kind, subject_id, predicate) WHERE ${LEGACY_FACT_ACTIVE_INDEX_PREDICATE};
CREATE INDEX IF NOT EXISTS ix_facts_subject
  ON facts(subject_kind, subject_id) WHERE superseded_by IS NULL;
CREATE INDEX IF NOT EXISTS ix_facts_predicate
  ON facts(predicate) WHERE superseded_by IS NULL;

-- D1 第 6 步：拉取率计数表（唯一写者 = SqliteFactService.recordFactPull）。
-- 为什么不给 facts 加聚合列：facts 由触发器 facts_no_rewrite 守着不可改写，
-- 把计数器写进那一行就是给不可变表开一个可变洞。独立表 + UPSERT，计数器自己的
-- 写者只有一个。主键 (fact_id, kind) 让「同一事实同一读点」天然一行。
CREATE TABLE IF NOT EXISTS fact_pull_counts (
  fact_id   TEXT NOT NULL,
  kind      TEXT NOT NULL CHECK (kind IN ('inject','search')),
  count     INTEGER NOT NULL DEFAULT 0,
  last_at   TEXT NOT NULL,
  PRIMARY KEY (fact_id, kind)
);
CREATE INDEX IF NOT EXISTS ix_fact_pull_counts_kind ON fact_pull_counts(kind);

CREATE TABLE IF NOT EXISTS user_read_cursors (
  user_id TEXT NOT NULL,
  conversation_key TEXT NOT NULL,
  last_read_at TEXT NOT NULL,
  last_read_id TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, conversation_key)
);

CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  workflow_name TEXT NOT NULL,
  run_number INTEGER NOT NULL,
  requirement_id TEXT NOT NULL,
  task_ids TEXT NOT NULL DEFAULT '[]',
  params TEXT NOT NULL DEFAULT '{}',
  role_mapping TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'running',
  triggered_by TEXT NOT NULL DEFAULT 'manual',
  project_id TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  -- Template at run start — the run renders from here, never from today's file
  template_version TEXT,
  template_hash TEXT,
  template_snapshot TEXT
);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_team ON workflow_runs(team_id, workflow_name);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_req ON workflow_runs(requirement_id);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_status ON workflow_runs(status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_runs_number ON workflow_runs(team_id, workflow_name, run_number);

CREATE TABLE IF NOT EXISTS workflow_schedules (
  team_id TEXT NOT NULL,
  workflow_name TEXT NOT NULL,
  schedule TEXT NOT NULL DEFAULT '{}',
  next_run_at TEXT,
  total_runs INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  paused INTEGER NOT NULL DEFAULT 0,
  last_role_mapping TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (team_id, workflow_name)
);

CREATE TABLE IF NOT EXISTS integrations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  display_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  config TEXT NOT NULL DEFAULT '{}',
  forward_rules TEXT DEFAULT '[]',
  last_verified_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_integrations_org ON integrations(org_id, platform);

-- ─── Messaging gateway (see docs/architecture/messaging-gateway.md §5) ────────
-- A platform hosts MANY bot instances (the root fix for "one platform = one bot");
-- channel_bindings then routes global / instance / native-channel traffic to an
-- agent. Both tables are additive: the legacy integrations table is retained
-- read-only and never altered by this slice.
CREATE TABLE IF NOT EXISTS platform_instances (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  label TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',
  capabilities TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_verified_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(org_id, platform, label)
);
CREATE INDEX IF NOT EXISTS idx_platform_instances_org ON platform_instances(org_id, platform);

-- NB: SQLite treats NULLs as DISTINCT in a UNIQUE index, so the unique key below
-- does NOT de-duplicate global / platform scopes (instance_id + native_id NULL).
-- One-row-per-scope is enforced by the migration's explicit WHERE NOT EXISTS
-- guards, never by this index.
CREATE TABLE IF NOT EXISTS channel_bindings (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  instance_id TEXT,
  native_id TEXT,
  kind TEXT,
  agent_id TEXT NOT NULL,
  -- 邮箱地址绑定（第六刀 §2.1）：同一张表上的另一种「谁拥有这个入口」。
  -- 可空 = 既有路由行；不接受回填（旧行 NULL 合法）。
  address TEXT,
  -- 撤销用时间戳表达，不删行（审计与「撤销后地址可重新认领」都需要历史）。
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(org_id, scope, instance_id, native_id)
);
CREATE INDEX IF NOT EXISTS idx_channel_bindings_org ON channel_bindings(org_id, scope);

CREATE TABLE IF NOT EXISTS pending_callbacks (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  origin_session_id TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'background_exec',
  delivery_mode TEXT NOT NULL DEFAULT 'in_session',
  command TEXT,
  note TEXT,
  correlation_id TEXT,
  origin_scenario TEXT,
  work_unit_ref TEXT,
  wake_at INTEGER,
  recurring_ms INTEGER,
  registered_at INTEGER NOT NULL,
  timeout_ms INTEGER NOT NULL DEFAULT 600000,
  claimed_by TEXT,
  lease_until INTEGER
);
CREATE INDEX IF NOT EXISTS idx_pending_callbacks_agent ON pending_callbacks(agent_id);

-- R9-2：等待（rest / wakeOn）的持久形态。写者唯一 = core 的 TriggerRegistry（经
-- SqliteSubscriptionRepo 写穿），本表不做任何独立判定：不到期、不去重、不改写。
-- agent_id 作主键 = 「一个 agent 最多一条等待」由 schema 强制，恢复时无需去重规则；
-- expires_at NOT NULL = 「无截止时间的等待」这一行写不进来（与内存类型同一条不变量）。
CREATE TABLE IF NOT EXISTS agent_subscriptions (
  agent_id TEXT PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  wake_on TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  once INTEGER NOT NULL DEFAULT 1,
  fired_at INTEGER
);

-- C10-B：外部信号源（webhook / RSS）的持久配置 + kill switch。
-- 有写者（SqliteExternalSourceRepo）+ 真流量（验收 ≥1 真事件）满足建表门。
-- enabled = 持久 kill switch：每 tick / 每 POST 现读 DB（无内存缓存 = 无第二写者），
-- 重启后状态保持。cursor = RSS 水位（重启不重扫全量）。新表走 CREATE IF NOT EXISTS
-- （SCHEMA_SQL 每次 init 都跑）⇒ fresh 与 upgraded 逻辑 schema 天然一致，无需迁移数组。
CREATE TABLE IF NOT EXISTS external_sources (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  address TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  cursor TEXT,
  last_event_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_external_sources_org ON external_sources(org_id);
CREATE INDEX IF NOT EXISTS idx_external_sources_kind_enabled ON external_sources(kind, enabled);

-- 删除异步化：一条「删除任务」= 请求路径只记的账，重活由后台 runner 执行。
--
-- 为什么必须有这张表：DELETE 团队/成员时若同步递归删除目录，单线程事件循环被占满，
-- 全站请求排队（实测单目录最高 196 万文件）。请求路径必须只写这一行然后返回 202，
-- 文件清理在后台按行推进。行是唯一的任务真相：内存里不留第二份状态。
--
-- 唯一写者 = DeletionJobService（enqueue 写 pending；runner 认领/收口）。
--
-- 状态机：pending -> running -> done | failed。failed 是**终态**，唯一出口是显式
-- 重试（requeue：failed -> pending），不给「重启自动重跑一个必失败
-- 的删除」留口子，也不留「只能改库才能恢复」的终态。
--
-- 没有 lease_until / attempts：这个库的删除 drainer 只有一个（唯一装配点是
-- api-server 里的 DeletionJobService，进程内单循环 + draining 布尔守卫）。
-- 租约的用途是区分「慢」和「死」；单进程里「死」只会发生一次 —— 进程没了，
-- 下次启动看到 running 就是孤儿行。所以启动一条 reclaimOrphaned 就够，
-- 不需要心跳，也不需要 attempts 计数（没有自动重跑，计数没有消费者）。
-- 僵尸判定没有丢：僵尸只可能在进程死后出现，进程死后必然重启，重启必扫 running。
-- 若将来真的支持第二个 drainer 连同一个库，租约与心跳必须一起加回来，
-- 否则两个 drainer 会把对方的 running 行当成僵尸回收。
-- 单进程串行消费是**正确性前提**（团队 job 与其成员 agent job 的 paths 会重叠），
-- 不是性能选择 —— 串行由进程内 drain 循环保证，不靠租约。
-- 清理：done 行由 pruneDone 有界批删（每次 LIMIT 500，走
-- idx_deletion_jobs_status_updated），failed 永不自动清。
--
-- org_id NOT NULL：本库每张业务表都有 org 维度；没有它，「同一目标是否已有未完成任务」
-- 的去重查询会跨组织命中（一个组织删 skill 被另一个组织的记录挡住，甚至读到别人的
-- paths）。kind='skill' 时 team_id 为空，但 org 不会空。
--
-- kind / status 用 CHECK 由 DB 强制：TS 联合类型挡不住线上脏值，一个字符写错
-- （如 runing）这行就永久掉出「还欠着活」的集合，静默变成孤儿目录且没有任何报警。
-- 注意：本文件按分号切分执行，约束内不得出现分号（注释里也不许出现，
-- 否则注释会被切成两半，报错位置指向几十行之后，极难定位）。
--
-- paths 是「延迟执行的任意目录删除能力」：只存**唯一写者校验过**的值
-- （assertSafeDeletionPaths：绝对路径、无 .. 段、解析最近存在祖先后的真实路径必须
-- 严格位于允许根内）。不另设 validated_paths 列 —— 那只是同一事实的第二份真相。
--
-- labels 是 write-once 快照（只 INSERT 时写，永不 UPDATE）：name 的事实源在
-- teams / agents 表，labels 只是「对象已不存在时给 UI 看的遗照」。一旦允许刷新，
-- 同一个 name 就有了两个写者。隐性约束：没有任何 UPDATE 语句可以写 labels。
--
-- JSON 列（agent_ids / human_user_ids / paths / labels）一律经 arrayToJson /
-- arrayFromJson 存取，不裸 JSON.stringify —— 否则 null / 单元素 / 混合形态会漂。
CREATE TABLE IF NOT EXISTS deletion_jobs (
  id             TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL REFERENCES organizations(id),
  kind           TEXT NOT NULL CHECK (kind IN ('team','agent','skill')),
  status         TEXT NOT NULL CHECK (status IN ('pending','running','done','failed')),
  team_id        TEXT,
  agent_ids      TEXT NOT NULL DEFAULT '[]',
  human_user_ids TEXT NOT NULL DEFAULT '[]',
  paths          TEXT NOT NULL DEFAULT '[]',
  labels         TEXT NOT NULL DEFAULT '[]',
  error          TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
  started_at     TEXT,
  finished_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_deletion_jobs_org_status ON deletion_jobs(org_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_deletion_jobs_status_updated ON deletion_jobs(status, updated_at);
`;

/**
 * C9-A: `facts` 的两条 DB 层守卫 —— **不可改写** 与 **身份必填**。
 *
 * 为什么不放进 SCHEMA_SQL：那段模板按 `;` 切分逐条 exec，`BEGIN … END` 里的分号
 * 会被切坏（切出来的碎片第一条就语法错）。触发器必须作为**完整语句**执行。
 *
 * 为什么是触发器而不是代码纪律：纪律要求"每个人都记得"，触发器只要求
 * "库存在"。一个不变量只能有一个执行点，而"没人会绕过它"的那个点是这里。
 *
 * facts_no_rewrite 的 WHEN 子句只覆盖**结论性**列：supersede 本身要写
 * superseded_by / superseded_at，那不是改写，是「新事实取代旧事实」的标记。
 */
const FACTS_TRIGGERS_SQL = `
CREATE TRIGGER IF NOT EXISTS facts_no_rewrite
BEFORE UPDATE ON facts
WHEN OLD.value_json        <> NEW.value_json
  OR OLD.predicate         <> NEW.predicate
  OR OLD.subject_kind      <> NEW.subject_kind
  OR OLD.subject_id        <> NEW.subject_id
  OR OLD.asserted_by       <> NEW.asserted_by
  OR OLD.work_unit_ref     <> NEW.work_unit_ref
  OR OLD.source_refs_json  <> NEW.source_refs_json
BEGIN
  SELECT RAISE(ABORT, 'facts are immutable; supersede instead');
END;

CREATE TRIGGER IF NOT EXISTS facts_require_provenance
BEFORE INSERT ON facts
WHEN NEW.work_unit_ref IS NULL OR TRIM(NEW.work_unit_ref) = ''
  OR NEW.asserted_by IS NULL OR TRIM(NEW.asserted_by) = ''
  OR NEW.source_refs_json IS NULL OR TRIM(NEW.source_refs_json) = ''
  -- T9 6a：证据的**形状**由库守（必须是 JSON 数组），证据的**最低条数**由
  -- 谓词族策略守（agent.focus / agent.procedure 允许空数组）。族名不写进触发器 ——
  -- 否则库里就多了一份策略副本，改族时要同时改两处。
  OR SUBSTR(TRIM(NEW.source_refs_json), 1, 1) <> '['
BEGIN
  SELECT RAISE(ABORT, 'facts require provenance: work_unit_ref, asserted_by, source_refs_json (JSON array)');
END;
`;

/**
 * T9 6a：结论表策略列与状态机。
 *
 * 为什么单独一段、且必须在**列迁移之后**执行：旧库在 SCHEMA_SQL 阶段还没有
 * scope_kind/state 等列，此时 CREATE TRIGGER 里出现 NEW.scope_kind，SQLite 会
 * 在**创建触发器时**就报 no such column（不是运行时才报），openSqlite 于是整体
 * 失败。实测过：触发器对列名的解析是建的时候就做的，所以引用“迁移后才存在的
 * 列”的触发器，只能排在 ALTER 之后。
 */
const FACTS_CLAIMS_GUARDS_SQL = `
CREATE TRIGGER IF NOT EXISTS facts_require_claim_columns
BEFORE INSERT ON facts
WHEN NEW.scope_kind IS NULL OR NEW.scope_id IS NULL
  OR NEW.visibility IS NULL OR NEW.state IS NULL
  OR NEW.injection IS NULL
BEGIN
  SELECT RAISE(ABORT, 'facts require claim columns: scope_kind, scope_id, visibility, state, injection (ttl_ms may be NULL)');
END;

-- 状态只能沿一个方向走：draft -> active -> superseded/expired，或 draft -> superseded。
-- 旧行回填是一次 OLD.state IS NULL 的一次性例外。非法转移在库里被拒，不靠代码纪律。
CREATE TRIGGER IF NOT EXISTS facts_state_transition
BEFORE UPDATE OF state ON facts
WHEN NOT (
  OLD.state IS NEW.state  -- 写其它列时不带状态变化（如 verify 的 fail），不是转移
  OR (OLD.state IS NULL AND NEW.state IS NOT NULL)
  OR (OLD.state = 'draft'  AND NEW.state IN ('active','superseded','expired'))
  OR (OLD.state = 'active' AND NEW.state IN ('superseded','expired'))
)
BEGIN
  SELECT RAISE(ABORT, 'illegal facts.state transition (draft -> active -> superseded|expired)');
END;
`;

/** 迁移之后的索引：依赖 scope/state 列，旧库上必须等 ALTER 补完。 */
const FACTS_CLAIM_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_facts_claim_scope
  ON facts(visibility, state, injection) WHERE superseded_by IS NULL;
`;

/**
 * 行级删除留痕（2026-12-11 事故后加）。
 *
 * 事故：`requirements` 表被整表清空（11-08 备份还有 395 行，12-11 只剩 0 行），
 * 而 428 个需求 id 仍被评论引用、355 个仍被任务引用。事后全量扫工具调用日志
 * （64,776 条）与三天 LLM 日志，**找不到任何一条删需求的执行记录** —— 因为
 * 平台对「行被删除」这件事零留痕：应用只软取消，代码里的硬删除零调用点，
 * 而任何外部进程（手敲 sqlite3 / 一次性脚本 / 库文件操作）删完什么都不留。
 *
 * 所以把留痕下沉到数据库本身：无论删除从哪来，都必须先在 audit_logs 留一条。
 * 触发器失败 ⇒ 删除被拒（宁可不删，也不要再出现一次「不知道谁删的」）。
 *
 * 为什么单独一段、并用 exec() 整段执行：SCHEMA_SQL 是按 ';' 切分逐条 exec 的，
 * 触发器体里的分号会被切断（与 FACTS_CLAIMS_GUARDS_SQL 同理）。
 */
const ROW_DELETE_AUDIT_SQL = `
CREATE TRIGGER IF NOT EXISTS requirements_delete_audit
AFTER DELETE ON requirements
BEGIN
  INSERT INTO audit_logs (id, event_type, agent_id, user_id, details, metadata, created_at)
  VALUES (
    'aud_' || lower(hex(randomblob(8))),
    'row_deleted',
    NULL,
    NULL,
    'requirements:' || OLD.id,
    json_object('table', 'requirements', 'id', OLD.id, 'status', OLD.status,
                'title', OLD.title, 'projectId', OLD.project_id),
    datetime('now')
  );
END;

CREATE TRIGGER IF NOT EXISTS tasks_delete_audit
AFTER DELETE ON tasks
BEGIN
  INSERT INTO audit_logs (id, event_type, agent_id, user_id, details, metadata, created_at)
  VALUES (
    'aud_' || lower(hex(randomblob(8))),
    'row_deleted',
    NULL,
    NULL,
    'tasks:' || OLD.id,
    json_object('table', 'tasks', 'id', OLD.id, 'status', OLD.status,
                'requirementId', OLD.requirement_id, 'title', OLD.title),
    datetime('now')
  );
END;

-- R13-T2：facts 行被删除同样必须留痕（谁删、删的哪条、当时状态、载荷是什么）。
-- 第一次大规模删除 = dream 产物退回（memory.consolidation_suggestion 的 draft 行）；
-- 载荷整体进 audit_logs ⇒ 退还可复原。
CREATE TRIGGER IF NOT EXISTS facts_delete_audit
AFTER DELETE ON facts
BEGIN
  INSERT INTO audit_logs (id, event_type, agent_id, user_id, details, metadata, created_at)
  VALUES (
    'aud_' || lower(hex(randomblob(8))),
    'row_deleted',
    NULL,
    NULL,
    'facts:' || OLD.id,
    json_object('table', 'facts', 'id', OLD.id, 'predicate', OLD.predicate,
                'state', OLD.state, 'injection', OLD.injection,
                'subjectKind', OLD.subject_kind, 'subjectId', OLD.subject_id,
                'workUnitRef', OLD.work_unit_ref, 'valueJson', OLD.value_json),
    datetime('now')
  );
END;
`;

// ─── facts「当前行」唯一索引：存量库升级健壮性（R12-A） ──────────────────────
// 设计：docs/architecture/facts.md（存量库升级兼容）。
// 这是**存量兼容**路径，不是功能：任何形状的库都必须能打开（P1），升级永不静默破坏（P2），
// 形状判定一律用结构读数（pragma / 规划器），不嗅探 sqlite_master 的 SQL 文本（P3）。

/** 按给定「当前行」谓词分组统计同 triple 的重复行（>1 组即为冲突）。 */
function findDuplicateFactGroups(
  db: DatabaseSync,
  rowPredicate: string,
): Array<{ subject_kind: string; subject_id: string; predicate: string; n: number }> {
  return db
    .prepare(
      `SELECT subject_kind, subject_id, predicate, COUNT(*) AS n
         FROM facts WHERE ${rowPredicate}
        GROUP BY 1, 2, 3 HAVING n > 1`,
    )
    .all() as Array<{ subject_kind: string; subject_id: string; predicate: string; n: number }>;
}

type FactsActiveIndexShape = 'absent' | 'current' | 'legacy' | 'unexpected';

/**
 * 结构读数判 `ux_facts_active` 形状（P3：不嗅探 SQL 文本）。
 *
 * - `absent`：无该索引；
 * - `current`：唯一/部分索引，列正是 `(subject_kind, subject_id, predicate)`，且部分谓词**含**
 *   `deleted_at IS NULL`（新谓词）——判据是「只按 `superseded_by IS NULL` 过滤的查询**无法**
 *   用该索引」（规划器 `no query solution`，因为部分索引谓词比查询更严，查询不蕴含它）；
 * - `legacy`：同列，但部分谓词只含 `superseded_by IS NULL`（旧谓词）——该查询**能**用该索引；
 * - `unexpected`：同名但不是我们建的那种形状（非唯一 / 非部分 / 列不符）——交由重建覆盖。
 *
 * 用「规划器可用性」而不是读回索引 SQL：这正是 `includes('deleted_at')` 要替掉的东西——
 * 从可执行语义判结构，而不是从载荷文本推断。
 */
export function factsActiveIndexShape(db: DatabaseSync): FactsActiveIndexShape {
  const list = db.prepare("PRAGMA index_list('facts')").all() as Array<{
    name: string;
    unique: number;
    partial: number;
  }>;
  const entry = list.find(r => r.name === 'ux_facts_active');
  if (!entry) return 'absent';
  if (!entry.unique || !entry.partial) return 'unexpected';
  const cols = (db.prepare("PRAGMA index_info('ux_facts_active')").all() as Array<{ name: string }>).map(c => c.name);
  if (cols.join(',') !== 'subject_kind,subject_id,predicate') return 'unexpected';
  // 谓词版本：旧谓词索引能服务「只按 superseded_by IS NULL 过滤」的查询；新谓词索引不能
  // （它多要求 deleted_at IS NULL，查询不蕴含它，规划器给 `no query solution`）。
  try {
    db.prepare(
      `EXPLAIN QUERY PLAN SELECT 1 FROM facts INDEXED BY ux_facts_active WHERE ${LEGACY_FACT_ACTIVE_INDEX_PREDICATE}`,
    ).all();
    return 'legacy';
  } catch {
    return 'current';
  }
}

/**
 * 原子重建 `ux_facts_active` 为新谓词唯一索引（自动含 DROP + CREATE，收进同一 SAVEPOINT）。
 * 失败 `ROLLBACK TO` 回滚到「旧索引仍在」的可用态，绝不留「DROP 成功、CREATE 失败」的中间态。
 * 调用方负责先做判重前置（有重复时不得调用本函数）。
 */
export function rebuildFactsActiveIndex(db: DatabaseSync): { ok: boolean; error?: string } {
  db.exec('SAVEPOINT ux_facts_active_rebuild');
  try {
    db.exec('DROP INDEX IF EXISTS ux_facts_active');
    db.exec(
      `CREATE UNIQUE INDEX ux_facts_active ON facts(subject_kind, subject_id, predicate) ` +
        `WHERE ${CURRENT_FACT_ROW_PREDICATE}`,
    );
    db.exec('RELEASE ux_facts_active_rebuild');
    return { ok: true };
  } catch (err) {
    try {
      db.exec('ROLLBACK TO ux_facts_active_rebuild');
      db.exec('RELEASE ux_facts_active_rebuild');
    } catch { /* savepoint 可能已随事务整体回滚 */ }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 该语句是否是我们自己 emit 的 `ux_facts_active` 唯一索引建表 DDL（用于单独护栏）。 */
function isFactsActiveIndexDdl(stmt: string): boolean {
  return /CREATE\s+UNIQUE\s+INDEX/i.test(stmt) && stmt.includes('ux_facts_active');
}

/**
 * SCHEMA_SQL 阶段建 `ux_facts_active`（**旧谓词** `WHERE superseded_by IS NULL`）的护栏。
 *
 * 这一步是 open 的第一道真正可能失败的 DDL，且早于列迁移与升级块 —— 一旦库里已存在
 * 重复「当前行」（索引曾缺失/被 DROP，或 retract 后重写产生墓碑+活跃同 triple 对），
 * 它直接 `UNIQUE constraint failed`（exit=19），应用**永久起不来**。事务化升级块修不到它。
 *
 * 处置（P1/P2）：先按这条 DDL **自己的**旧谓词判重；命中 ⇒ 跳过建索引（保持可打开态）+
 * 结构化 warn 列出冲突 triple 与计数（绝不静默删行）；未命中才建，建失败也只降级不抛。
 * 真正的「当前行」唯一索引在列迁移之后由升级块按新谓词判重后原子重建。
 */
function createFactsActiveIndexAtSchemaStage(db: DatabaseSync, ddl: string): void {
  let dups: ReturnType<typeof findDuplicateFactGroups> = [];
  try {
    // 旧谓词判据（此刻 `deleted_at` 可能还不存在，按这条 DDL 自身的谓词判才准）。
    dups = findDuplicateFactGroups(db, LEGACY_FACT_ACTIVE_INDEX_PREDICATE);
  } catch {
    dups = []; // facts 表尚未就绪（理论不该发生：CREATE TABLE 在本 DDL 之前）——按 0 处理，交给出错降级
  }
  if (dups.length > 0) {
    log.warn(
      `Schema: skipped creating ux_facts_active (legacy predicate) — DB already has ` +
        `${dups.length} duplicate superseded_by-IS-NULL group(s); keeping DB openable (no rows deleted). ` +
        `Conflicts: ${JSON.stringify(dups.slice(0, 20))}${dups.length > 20 ? ` …(+${dups.length - 20})` : ''}. ` +
        `The current-row unique index will be (re)built after column migration by the upgrade block.`,
    );
    return;
  }
  try {
    db.exec(ddl);
  } catch (err) {
    // 兜底：即便判重通过仍建失败（并发写入 / 极端形状），也只降级、绝不 wedge。
    log.warn(
      `Schema: creating ux_facts_active (legacy predicate) failed — degrading to openable-without-index: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ─── Open / close ────────────────────────────────────────────────────────────

let _db: DatabaseSync | null = null;

export function openSqlite(dbPath: string): DatabaseSync {
  if (_db) return _db;
  mkdirSync(dirname(dbPath), { recursive: true });
  _db = new DatabaseSync(dbPath);
  _db.exec('PRAGMA journal_mode = WAL');
  _db.exec('PRAGMA foreign_keys = ON');
  _db.exec('PRAGMA busy_timeout = 5000');
  // 实测（2026-11-16）：库已经 12 GB，最大的三张日志表 447 万 / 379 万 / 295 万行，
  // 而 SQLite 默认只给 2 MB 页缓存、且 mmap 关闭 —— 任何冷读都走磁盘。
  // 这条页面自己的查询确实亚毫秒（索引覆盖），但一旦触到日志表就会反复读盘，
  // 那就是用户感受到的“整体卡”。
  //
  // cache_size 负数 = KiB（-131072 = 128 MB）；mmap_size 让读走内存映射（256 MB）。
  // 两者相加只有 384 MB，相对于 12 GB 库是保守值；不支持 mmap 的平台会忽略。
  try {
    _db.exec('PRAGMA cache_size = -131072');
    _db.exec('PRAGMA mmap_size = 268435456');
  } catch { /* 平台不支持时忽略，不阻塞启动 */ }

  // ── schema 自举：建表 / 加列 / 建索引全部包在**一个事务**里 ────────────────
  // 原先这三段每条 DDL 都是独立提交 = 每条一次 fsync。WAL + synchronous=FULL
  // 下 Windows 实测 20–25 ms/条，schema 有 100+ 条 → 每次打开**新库**要 2.5 s。
  // 这笔钱每个首次启动的用户都要付（APFS 上只有 ~90 ms，所以在 mac 上从未暴露）；
  // CI 里每个用例都新建库，于是整套 271 个用例在 Windows 上要跑 20 分钟。
  // 一个事务 = 一次提交 = 一次 fsync。附带好处：schema 初始化变成原子的 ——
  // 中途崩溃不会再留下半个库（原先也没有事务，这个洞一直开着）。
  _db.exec('BEGIN IMMEDIATE');
  try {
    for (const stmt of SCHEMA_SQL.split(';')
      .map(s => s.trim())
      .filter(Boolean)) {
      // R12-A：`ux_facts_active` 的唯一索引 DDL 是**旧谓词**（`WHERE superseded_by IS NULL`），
      // 旧库打开时 `deleted_at` 列还不存在，所以必须保持旧（见 SCHEMA_SQL 注释）。
      // 但任一形状的库都必须能打开（P1）：这条 DDL 是 open 的第一道真正可能失败的 DDL ——
      // 若库里已存在重复「当前行」（索引曾缺失/被 DROP，含 retract 后重写产生的
      // 墓碑+活跃同 triple 对），它直接 `UNIQUE constraint failed`（exit=19），应用永久起不来。
      // 处置：这条 DDL 单独护栏 —— 先判重（按它自己的旧谓词），命中则跳过并结构化 warn；
      // 未命中才建，失败也只降级不抛（P2：不静默破坏、不打不开）。真正的「当前行」唯一索引
      // 在列迁移之后的升级块按新谓词判重后原子重建。
      if (isFactsActiveIndexDdl(stmt)) {
        createFactsActiveIndexAtSchemaStage(_db, stmt);
        continue;
      }
      _db.exec(stmt);
    }

    // C9-A: facts 的两条守卫（不可改写 / 身份必填）。整段执行 —— 触发器体内有分号，
    // 不能过上面的逐条切分。放在同一事务内，与建表同生同灭。
    _db.exec(FACTS_TRIGGERS_SQL);

  // Migrations for existing databases: add columns that were introduced after initial schema
  const migrations: Array<{ table: string; column: string; sql: string }> = [
    { table: 'tasks', column: 'blocked_by', sql: "ALTER TABLE tasks ADD COLUMN blocked_by TEXT DEFAULT '[]'" },
    // 为什么被 blocked（deps / hold）。旧行为 NULL —— 读取方按 blocked_by 回退推断，
    // 与引入本列之前的行为一致，所以不需要回填。
    { table: 'tasks', column: 'blocked_reason', sql: 'ALTER TABLE tasks ADD COLUMN blocked_reason TEXT' },
    // Requirements may now be blocked like tasks (with the same reason discriminant).
    { table: 'requirements', column: 'blocked_reason', sql: 'ALTER TABLE requirements ADD COLUMN blocked_reason TEXT' },
    // 迁移缘由也记在迁移行上：历史时间线要回答「**那一次**为什么 blocked」，
    // 而实体列只保存当前值（离开 blocked 即清空）。旧行为 NULL —— 读取方按
    // 退出原因推断（org-manager/status-history-reason.ts），不回填。
    { table: 'status_transitions', column: 'blocked_reason', sql: 'ALTER TABLE status_transitions ADD COLUMN blocked_reason TEXT' },
    { table: 'tasks', column: 'deliverables', sql: "ALTER TABLE tasks ADD COLUMN deliverables TEXT" },
    { table: 'tasks', column: 'project_id', sql: "ALTER TABLE tasks ADD COLUMN project_id TEXT" },
    { table: 'tasks', column: 'created_by', sql: "ALTER TABLE tasks ADD COLUMN created_by TEXT" },
    { table: 'tasks', column: 'updated_by', sql: "ALTER TABLE tasks ADD COLUMN updated_by TEXT" },
    { table: 'tasks', column: 'task_type', sql: "ALTER TABLE tasks ADD COLUMN task_type TEXT NOT NULL DEFAULT 'standard'" },
    { table: 'tasks', column: 'schedule_config', sql: "ALTER TABLE tasks ADD COLUMN schedule_config TEXT" },
    { table: 'tasks', column: 'due_at', sql: "ALTER TABLE tasks ADD COLUMN due_at TEXT" },
    { table: 'tasks', column: 'open_question', sql: "ALTER TABLE tasks ADD COLUMN open_question TEXT" },
    // 何时进入当前状态（Overview 待办队列按真实等待时长排序）。旧行没有这项事实，
    // 迁移后立即用 updated_at 回填 —— 详见下面 addedColumns 处的回填步骤。
    { table: 'tasks', column: 'status_changed_at', sql: 'ALTER TABLE tasks ADD COLUMN status_changed_at TEXT' },
    { table: 'tasks', column: 'decisions', sql: "ALTER TABLE tasks ADD COLUMN decisions TEXT DEFAULT '[]'" },
    // Workflow identity (2026-10-27): a workflow task belongs to exactly one
    // (run, step). Structural columns replace the old `step: <id>` marker in
    // notes; `migrateWorkflowTaskIdentity` backfills existing rows once.
    { table: 'tasks', column: 'workflow_run_id', sql: "ALTER TABLE tasks ADD COLUMN workflow_run_id TEXT" },
    { table: 'tasks', column: 'workflow_step_id', sql: "ALTER TABLE tasks ADD COLUMN workflow_step_id TEXT" },
    // Run-time template snapshot (2026-10-27): a run must render with the
    // template it started with, not whatever the file says today.
    { table: 'workflow_runs', column: 'template_version', sql: "ALTER TABLE workflow_runs ADD COLUMN template_version TEXT" },
    { table: 'workflow_runs', column: 'template_hash', sql: "ALTER TABLE workflow_runs ADD COLUMN template_hash TEXT" },
    { table: 'workflow_runs', column: 'template_snapshot', sql: "ALTER TABLE workflow_runs ADD COLUMN template_snapshot TEXT" },
    { table: 'channel_messages', column: 'metadata', sql: "ALTER TABLE channel_messages ADD COLUMN metadata TEXT DEFAULT '{}'" },
    { table: 'task_logs', column: 'execution_round', sql: "ALTER TABLE task_logs ADD COLUMN execution_round INTEGER NOT NULL DEFAULT 1" },
    { table: 'tasks', column: 'execution_round', sql: "ALTER TABLE tasks ADD COLUMN execution_round INTEGER NOT NULL DEFAULT 1" },
    { table: 'tasks', column: 'reviewer_agent_id', sql: "ALTER TABLE tasks ADD COLUMN reviewer_agent_id TEXT NOT NULL DEFAULT ''" },
    { table: 'tasks', column: 'reviewer_type', sql: "ALTER TABLE tasks ADD COLUMN reviewer_type TEXT DEFAULT 'agent'" },
    { table: 'tasks', column: 'subtasks', sql: "ALTER TABLE tasks ADD COLUMN subtasks TEXT DEFAULT '[]'" },
    { table: 'deliverables', column: 'artifact_type', sql: "ALTER TABLE deliverables ADD COLUMN artifact_type TEXT" },
    { table: 'deliverables', column: 'artifact_data', sql: "ALTER TABLE deliverables ADD COLUMN artifact_data TEXT" },
    { table: 'organizations', column: 'manager_agent_id', sql: "ALTER TABLE organizations ADD COLUMN manager_agent_id TEXT" },
    { table: 'task_comments', column: 'mentions', sql: "ALTER TABLE task_comments ADD COLUMN mentions TEXT DEFAULT '[]'" },
    { table: 'task_comments', column: 'activity_id', sql: "ALTER TABLE task_comments ADD COLUMN activity_id TEXT" },
    { table: 'requirement_comments', column: 'activity_id', sql: "ALTER TABLE requirement_comments ADD COLUMN activity_id TEXT" },
    { table: 'agent_activities', column: 'mailbox_item_id', sql: "ALTER TABLE agent_activities ADD COLUMN mailbox_item_id TEXT" },
    { table: 'agent_activities', column: 'summary', sql: "ALTER TABLE agent_activities ADD COLUMN summary TEXT DEFAULT ''" },
    { table: 'agent_activities', column: 'keywords', sql: "ALTER TABLE agent_activities ADD COLUMN keywords TEXT DEFAULT ''" },
    { table: 'chat_sessions', column: 'is_main', sql: "ALTER TABLE chat_sessions ADD COLUMN is_main INTEGER NOT NULL DEFAULT 0" },
    { table: 'chat_sessions', column: 'metadata', sql: "ALTER TABLE chat_sessions ADD COLUMN metadata TEXT" },
    { table: 'mailbox_items', column: 'retry_count', sql: "ALTER TABLE mailbox_items ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0" },
    { table: 'mailbox_items', column: 'claimed_by', sql: "ALTER TABLE mailbox_items ADD COLUMN claimed_by TEXT" },
    { table: 'mailbox_items', column: 'lease_until', sql: "ALTER TABLE mailbox_items ADD COLUMN lease_until TEXT" },
    { table: 'mailbox_items', column: 'dedup_key', sql: "ALTER TABLE mailbox_items ADD COLUMN dedup_key TEXT" },
    // P3 precondition: a persisted callback is loaded into EVERY process memory at
    // startup, so without a claim two processes deliver the same wakeup twice. The
    // sibling table mailbox_items already carries exactly this pair; this brings the
    // callback queue to the same standard. Nullable, so existing rows stay readable
    // and become claimable -- no data rewrite.
    { table: 'pending_callbacks', column: 'claimed_by', sql: "ALTER TABLE pending_callbacks ADD COLUMN claimed_by TEXT" },
    { table: 'pending_callbacks', column: 'lease_until', sql: "ALTER TABLE pending_callbacks ADD COLUMN lease_until INTEGER" },
    { table: 'users', column: 'avatar_url', sql: "ALTER TABLE users ADD COLUMN avatar_url TEXT" },
    { table: 'users', column: 'invite_token', sql: "ALTER TABLE users ADD COLUMN invite_token TEXT" },
    { table: 'users', column: 'invite_expires_at', sql: "ALTER TABLE users ADD COLUMN invite_expires_at TEXT" },
    { table: 'agents', column: 'avatar_url', sql: "ALTER TABLE agents ADD COLUMN avatar_url TEXT" },
    { table: 'teams', column: 'avatar_url', sql: "ALTER TABLE teams ADD COLUMN avatar_url TEXT" },
    { table: 'channel_messages', column: 'reply_to_id', sql: "ALTER TABLE channel_messages ADD COLUMN reply_to_id TEXT" },
    { table: 'approvals', column: 'approver_user_ids', sql: "ALTER TABLE approvals ADD COLUMN approver_user_ids TEXT" },
    { table: 'requirements', column: 'rejected_by', sql: 'ALTER TABLE requirements ADD COLUMN rejected_by TEXT' },
    // 里程碑（2026-11-28）：旧库补列，新库已在 DDL 里。没有回填 —— NULL 就是「未归属」，
    // 这正是既有需求的正确语义。
    { table: 'requirements', column: 'milestone_id', sql: 'ALTER TABLE requirements ADD COLUMN milestone_id TEXT' },
    // ── D2 / D5（2026-12-10）───────────────────────────────────────────────
    // trust_level：新库在 DDL 里；旧库补列。DEFAULT 'probation' 使历史行无需回填。
    { table: 'agents', column: 'trust_level', sql: "ALTER TABLE agents ADD COLUMN trust_level TEXT NOT NULL DEFAULT 'probation'" },
    // approval_tier：建卡时落下的审批档位决定（可空 = 本列引入前建的历史卡）。
    { table: 'tasks', column: 'approval_tier', sql: 'ALTER TABLE tasks ADD COLUMN approval_tier TEXT' },
    // completion_criteria / acceptor：旧需求为 NULL（未写判据、未指定受理人），不回填。
    { table: 'requirements', column: 'completion_criteria', sql: 'ALTER TABLE requirements ADD COLUMN completion_criteria TEXT' },
    { table: 'requirements', column: 'acceptor', sql: 'ALTER TABLE requirements ADD COLUMN acceptor TEXT' },
    { table: 'projects', column: 'created_by', sql: 'ALTER TABLE projects ADD COLUMN created_by TEXT' },
    { table: 'approvals', column: 'target_user_id', sql: 'ALTER TABLE approvals ADD COLUMN target_user_id TEXT' },
    { table: 'users', column: 'deleted_at', sql: 'ALTER TABLE users ADD COLUMN deleted_at TEXT' },
    { table: 'users', column: 'hub_user_id', sql: 'ALTER TABLE users ADD COLUMN hub_user_id TEXT' },
    { table: 'users', column: 'hub_username', sql: 'ALTER TABLE users ADD COLUMN hub_username TEXT' },
    { table: 'users', column: 'hub_token', sql: 'ALTER TABLE users ADD COLUMN hub_token TEXT' },
    { table: 'agents', column: 'deleted_at', sql: 'ALTER TABLE agents ADD COLUMN deleted_at TEXT' },
    { table: 'agents', column: 'disabled', sql: 'ALTER TABLE agents ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0' },
    // A5: 自主档位。ADD COLUMN 带 DEFAULT，SQLite 会让历史行读出来就是 'act'，
    // 与加列之前的行为一致，因此不需要回填、也不需要迁移数据。
    { table: 'agents', column: 'autonomy', sql: "ALTER TABLE agents ADD COLUMN autonomy TEXT NOT NULL DEFAULT 'act'" },
    // C10-C: cross-org trust policy. The DEFAULT backfills existing rows at
    // ALTER time — compatible read, no data rewrite. Elevation to 'auto' goes
    // through OrganizationService (human approval + audit row), never raw SQL.
    { table: 'organizations', column: 'cross_org_policy', sql: "ALTER TABLE organizations ADD COLUMN cross_org_policy TEXT NOT NULL DEFAULT 'observe'" },
    // C10-F: org-level external ingress. ADD COLUMN + DEFAULT backfills existing
    // rows to 'off' at ALTER time — no data rewrite, and the safe state is the
    // one an upgrading install lands on. Flipping it is a human action
    // (OrganizationService.setExternalIngress), never raw SQL.
    { table: 'organizations', column: 'external_ingress', sql: "ALTER TABLE organizations ADD COLUMN external_ingress TEXT NOT NULL DEFAULT 'off'" },
    // ①-2：决策行也要能回答「谁在哪个回合撤销了什么」。可空且不回填 ——
    // 加列之前的 22.7 万行属于旧纪元，NULL 是诚实的「不知道」，不是缺失。
    { table: 'agent_decisions', column: 'work_unit_ref', sql: 'ALTER TABLE agent_decisions ADD COLUMN work_unit_ref TEXT' },
    { table: 'agent_decisions', column: 'source', sql: 'ALTER TABLE agent_decisions ADD COLUMN source TEXT' },
    { table: 'agent_decisions', column: 'overrode', sql: 'ALTER TABLE agent_decisions ADD COLUMN overrode TEXT' },
    { table: 'deliverables', column: 'format', sql: 'ALTER TABLE deliverables ADD COLUMN format TEXT' },
    { table: 'deliverables', column: 'hub_share_id', sql: 'ALTER TABLE deliverables ADD COLUMN hub_share_id TEXT' },
    { table: 'deliverables', column: 'share_status', sql: 'ALTER TABLE deliverables ADD COLUMN share_status TEXT' },
    { table: 'deliverables', column: 'share_url', sql: 'ALTER TABLE deliverables ADD COLUMN share_url TEXT' },
    { table: 'deliverables', column: 'share_visibility', sql: 'ALTER TABLE deliverables ADD COLUMN share_visibility TEXT' },
    { table: 'deliverables', column: 'share_reason', sql: 'ALTER TABLE deliverables ADD COLUMN share_reason TEXT' },
    { table: 'task_comments', column: 'reply_to_id', sql: 'ALTER TABLE task_comments ADD COLUMN reply_to_id TEXT' },
    { table: 'requirement_comments', column: 'reply_to_id', sql: 'ALTER TABLE requirement_comments ADD COLUMN reply_to_id TEXT' },
    { table: 'tasks', column: 'completion_summary', sql: 'ALTER TABLE tasks ADD COLUMN completion_summary TEXT' },
    { table: 'requirements', column: 'goal_config', sql: 'ALTER TABLE requirements ADD COLUMN goal_config TEXT' },
    { table: 'approvals', column: 'questions', sql: 'ALTER TABLE approvals ADD COLUMN questions TEXT' },
    { table: 'approvals', column: 'answers', sql: 'ALTER TABLE approvals ADD COLUMN answers TEXT' },
    { table: 'approvals', column: 'applied_at', sql: 'ALTER TABLE approvals ADD COLUMN applied_at TEXT' },
    { table: 'approvals', column: 'applied_intent', sql: 'ALTER TABLE approvals ADD COLUMN applied_intent TEXT' },
    { table: 'users', column: 'preferences', sql: 'ALTER TABLE users ADD COLUMN preferences TEXT' },
    { table: 'pending_callbacks', column: 'delivery_mode', sql: "ALTER TABLE pending_callbacks ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'in_session'" },
    { table: 'pending_callbacks', column: 'note', sql: 'ALTER TABLE pending_callbacks ADD COLUMN note TEXT' },
    { table: 'pending_callbacks', column: 'correlation_id', sql: 'ALTER TABLE pending_callbacks ADD COLUMN correlation_id TEXT' },
    { table: 'pending_callbacks', column: 'wake_at', sql: 'ALTER TABLE pending_callbacks ADD COLUMN wake_at INTEGER' },
    { table: 'pending_callbacks', column: 'recurring_ms', sql: 'ALTER TABLE pending_callbacks ADD COLUMN recurring_ms INTEGER' },
    // Callback lineage must survive restarts: the scenario + work-unit identity of
    // the launching turn are the ONLY facts that let a completion continue the
    // right entity with the right tool pack. Previously originScenario existed
    // only in process memory (save/loadAll dropped it) — a restart silently
    // downgraded every pending callback to the heartbeat reflex pack.
    { table: 'pending_callbacks', column: 'origin_scenario', sql: 'ALTER TABLE pending_callbacks ADD COLUMN origin_scenario TEXT' },
    { table: 'pending_callbacks', column: 'work_unit_ref', sql: 'ALTER TABLE pending_callbacks ADD COLUMN work_unit_ref TEXT' },
    // ─── 知识库（V2 数据模型：知识库文件 = deliverable source='knowledge' + project knowledge_base_paths）────────────
    { table: 'projects', column: 'knowledge_base_paths', sql: "ALTER TABLE projects ADD COLUMN knowledge_base_paths TEXT DEFAULT '[]'" },
    { table: 'deliverables', column: 'source', sql: "ALTER TABLE deliverables ADD COLUMN source TEXT NOT NULL DEFAULT 'agent'" },
    { table: 'deliverables', column: 'knowledge_root', sql: 'ALTER TABLE deliverables ADD COLUMN knowledge_root TEXT' },
    { table: 'deliverables', column: 'content', sql: 'ALTER TABLE deliverables ADD COLUMN content TEXT' },
    // ─── 第六刀 C1：地址绑定（执行文档 §2.1）。只加可空列，旧行 NULL 合法，不回填 ──
    // ─── 第六刀 C2：信封列（执行文档 §2.1）。只加可空列，旧行 NULL 合法，不回填 ───
    // `work_unit_ref` 只加列、**不写值**：C7 才有唯一写者，避免先建引用后建实体。
    // `message_id` 是 `envelope.messageId` 的投影列：唯一性必须由**索引**裁决，
    // 而 JSON blob 无法可靠索引 —— 投影 + 部分唯一索引，才能让「同一条消息投两次」
    // 在结构上不可表达（V5）。
    { table: 'mailbox_items', column: 'envelope', sql: 'ALTER TABLE mailbox_items ADD COLUMN envelope TEXT' },
    { table: 'mailbox_items', column: 'work_unit_ref', sql: 'ALTER TABLE mailbox_items ADD COLUMN work_unit_ref TEXT' },
    { table: 'mailbox_items', column: 'signal_class', sql: 'ALTER TABLE mailbox_items ADD COLUMN signal_class TEXT' },
    { table: 'mailbox_items', column: 'intent', sql: 'ALTER TABLE mailbox_items ADD COLUMN intent TEXT' },
    // 工作记录：把「这条记录属于哪个实体」物化下来（kind/id 两列）。
    // 旧行这两列为 NULL —— 读路径继续走原解析兜底（兼容旧库），下一次扫描时惰性回填。
    { table: 'mailbox_items', column: 'entity_kind', sql: 'ALTER TABLE mailbox_items ADD COLUMN entity_kind TEXT' },
    { table: 'mailbox_items', column: 'entity_id', sql: 'ALTER TABLE mailbox_items ADD COLUMN entity_id TEXT' },
    { table: 'mailbox_items', column: 'message_id', sql: 'ALTER TABLE mailbox_items ADD COLUMN message_id TEXT' },
    { table: 'mailbox_items', column: 'drop_reason', sql: 'ALTER TABLE mailbox_items ADD COLUMN drop_reason TEXT' },
    { table: 'mailbox_items', column: 'bounce_target', sql: 'ALTER TABLE mailbox_items ADD COLUMN bounce_target TEXT' },
    // ─── 第六刀 C1：地址绑定（执行文档 §2.1）。只加可空列，旧行 NULL 合法，不回填 ──
    { table: 'channel_bindings', column: 'address', sql: 'ALTER TABLE channel_bindings ADD COLUMN address TEXT' },
    { table: 'channel_bindings', column: 'revoked_at', sql: 'ALTER TABLE channel_bindings ADD COLUMN revoked_at TEXT' },
    // ─── C10-A：身份列（计划 §A）。只加可空列；唯一的数据写入是下方 org_slug
    // 的显式 backfill（org_<id>，绝不从 name 推导）。索引在迁移之后建。 ───
    { table: 'organizations', column: 'org_slug', sql: 'ALTER TABLE organizations ADD COLUMN org_slug TEXT' },
    // C10-D：hub 身份列。只加可空列、不回填 —— hub_org_id IS NULL 就是「从未
    // 对齐过」，回填等于编造一份没发生过的历史。对齐只发生在登录时（bindHubOrg）。
    { table: 'organizations', column: 'hub_org_id', sql: 'ALTER TABLE organizations ADD COLUMN hub_org_id TEXT' },
    { table: 'organizations', column: 'hub_synced_at', sql: 'ALTER TABLE organizations ADD COLUMN hub_synced_at TEXT' },
    { table: 'agents', column: 'agent_alias', sql: 'ALTER TABLE agents ADD COLUMN agent_alias TEXT' },
    // ─── 第九刀 C9-B：观测四表加可空 work_unit_ref（契约见 docs/architecture/derived-views.md）──
    // 只加列、不回填：~9M 历史行保持 NULL（= 早于身份链）。回填等于制造第二份历史真相。
    // 索引在下面「依赖迁移列的索引」段创建 —— 老库上列还不存在时建索引会直接报错。
    { table: 'agent_activities', column: 'work_unit_ref', sql: 'ALTER TABLE agent_activities ADD COLUMN work_unit_ref TEXT' },
    { table: 'agent_activity_logs', column: 'work_unit_ref', sql: 'ALTER TABLE agent_activity_logs ADD COLUMN work_unit_ref TEXT' },
    { table: 'execution_stream_logs', column: 'work_unit_ref', sql: 'ALTER TABLE execution_stream_logs ADD COLUMN work_unit_ref TEXT' },
    { table: 'task_logs', column: 'work_unit_ref', sql: 'ALTER TABLE task_logs ADD COLUMN work_unit_ref TEXT' },
    // T9 6a：结论表五组策略列。列可空（迁移形状），旧行由下面的一次性回填写满；
    // 新行由插入守卫 facts_require_claim_columns 拒绝空值 —— 不用 DEFAULT 伪造语义。
    // CHECK 枚举就是拒绝非法值的唯一执行点（不依赖代码 Discipline）。
    { table: 'facts', column: 'scope_kind', sql: "ALTER TABLE facts ADD COLUMN scope_kind TEXT CHECK (scope_kind IS NULL OR scope_kind IN ('agent','team','org'))" },
    { table: 'facts', column: 'scope_id', sql: 'ALTER TABLE facts ADD COLUMN scope_id TEXT' },
    { table: 'facts', column: 'visibility', sql: "ALTER TABLE facts ADD COLUMN visibility TEXT CHECK (visibility IS NULL OR visibility IN ('private','team','org'))" },
    { table: 'facts', column: 'state', sql: "ALTER TABLE facts ADD COLUMN state TEXT CHECK (state IS NULL OR state IN ('draft','active','superseded','expired'))" },
    { table: 'facts', column: 'ttl_ms', sql: 'ALTER TABLE facts ADD COLUMN ttl_ms INTEGER CHECK (ttl_ms IS NULL OR ttl_ms >= 0)' },
    { table: 'facts', column: 'injection', sql: "ALTER TABLE facts ADD COLUMN injection TEXT CHECK (injection IS NULL OR injection IN ('index','pull','prereq','audit_only'))" },
    // C 缺陷（2026-12-12）：删除 = 墓碑事件（deleted_at），不是空正文墓碑。
    // 旧行全 NULL ⇒ 与「未删除」等价；新行只由 SqliteFactService.retract() 写时间戳。
    { table: 'facts', column: 'deleted_at', sql: 'ALTER TABLE facts ADD COLUMN deleted_at TEXT' },
    // ─── D4：谁该回（group_chat_members.role）───
    // 老库的每条成员行都是「看得见、不欠回合」⇒ 回填 'member' 不是编造历史，而是
    // 引入该列之前平台唯一存在过的语义（当时没有 owner 概念，谁都不兜底）。
    // 幂等：PRAGMA table_info 已存在则整段跳过，重复打开库不写任何一行。
    // 团队群的 owner 不进这张表 —— 由 team.manager_id 派生，一个事实一个写者。
    { table: 'group_chat_members', column: 'role', sql: "ALTER TABLE group_chat_members ADD COLUMN role TEXT NOT NULL DEFAULT 'member'" },
  ];
    const addedColumns: string[] = [];
    for (const m of migrations) {
      const cols = _db.prepare(`PRAGMA table_info(${m.table})`).all() as Array<{ name: string }>;
      if (!cols.some(c => c.name === m.column)) {
        _db.exec(m.sql);
        addedColumns.push(`${m.table}.${m.column}`);
        log.info(`Migration: added column ${m.column} to ${m.table}`);      }
    }

    // ─── D3：Channel 成员角色的幂等回填 ───
    // `role` 由 T7 以 `DEFAULT 'member'` 引入 ⇒ 既有成员行本就 = `'member'`；guest 从来不落表
    // （设计稿 D3：外部人只单点直聊、不进队列、不落表），故**没有需要从身份反推成 guest 的存量**。
    // 这里只做一件幂等且安全的事：把任何落在三人集合之外的脏值（老库/外部写坏）**fail-closed
    // 归一为 `'guest'`**，与读侧 `storedRole()` 的降级方向一致（释放侧同向：不认识的角色不给权限）。
    // 为何不归一为 `'member'`：「迁移先跑」只是运行期时序不变量，不是数据库不变量——只读打开、
    // 迁移块被跳、人工改库任一发生，同一个脏值就会在迁移口被**提权**、在读口被**降权**。
    // 第二次打开库时该 UPDATE 命中 0 行 —— 幂等，不写任何真实行。
    {
      const res = _db
        // 白名单反向：只归一「三人集合之外」的脏值。**绝不用「非 member 一律归 member」**
        // —— owner 行合法存在，那样写会把 owner 全降级 ⇒ `getOwner` 返 null ⇒ 群里没人兜底。
        // `role` 列是 NOT NULL DEFAULT 'member'，NULL 腿不可达，故不写 `role IS NULL OR`。
        .prepare("UPDATE group_chat_members SET role = 'guest' WHERE role NOT IN ('owner','member','guest')")
        .run();
      if (Number(res.changes) > 0) {
        log.info(`Migration: normalized ${Number(res.changes)} illegal group_chat_members.role value(s) to 'guest' (fail-closed)`);
      }
    }

    // T13 死字段清理：只在「老库仍存在该列」时 DROP。新库的 SCHEMA_SQL 已不含这些列，
    // PRAGMA 查不到 ⇒ 跳过（幂等）。老库升级后列消失 ⇒ 与 fresh 库的全列形状比对一致
    // （见 packages/storage/test/c10-a-identity-columns.test.ts:100 的 fresh-vs-upgraded）。
    // 这些列全仓零 reader/writer（删列前的实证见 T13 卡面），无索引/视图引用 ⇒ DROP 安全。
    const dropColumns: Array<{ table: string; column: string }> = [
      { table: 'agents', column: 'compute_config' },
      { table: 'agents', column: 'channels' },
      { table: 'agents', column: 'active_task_ids' },
      { table: 'teams', column: 'lead_agent_id' },
    ];
    for (const d of dropColumns) {
      const cols = _db.prepare(`PRAGMA table_info(${d.table})`).all() as Array<{ name: string }>;
      if (cols.some(c => c.name === d.column)) {
        _db.exec(`ALTER TABLE ${d.table} DROP COLUMN ${d.column}`);
        log.info(`Migration: dropped dead column ${d.column} from ${d.table}`);
      }
    }

    // T9 6a：结论表五列的一次性回填（只在「这一次升级刚好补上 facts.state」时执行）。
    //
    // 回填写在手边的判据：
    //   scope_kind/scope_id —— agent 主体的结论属于该 agent（scope=agent:subject_id）；
    //     其余主体（task/requirement/work_unit/deliverable）没有记录归属团队，
    //     旧行 scope=team, scope_id=''（如实说「不知道属于哪个 team」，不编一个）。
    //   visibility —— 旧行全部 team（卡面口径），新行按谓词族取 private/org。
    //   state —— **登记在闭集里**的谓词（含开放族形状）→ active；未登记的遗留谓词
    //     （实测 memory.consolidation_suggestion 82 行，是 dream 产物）→ draft。
    //     这是设计稿 D1「梦的整理建议不占结论表」的落实：数据不删，但不进目录。
    //   injection —— 登记谓词取**族策略的默认值**（task.* → prereq，T9b ⑥；
    //     不在这里重复定义）；未登记谓词 → audit_only（draft 行只给审计页看）。
    //   ttl_ms —— 旧行保持 NULL（不过期）：给历史行补一个开始计时的时刻就是伪造时间。
    if (addedColumns.includes('facts.state')) {
      _db
        .prepare(
          `UPDATE facts SET
             scope_kind = CASE WHEN subject_kind = 'agent' THEN 'agent' ELSE 'team' END,
             scope_id   = CASE WHEN subject_kind = 'agent' THEN subject_id ELSE '' END,
             visibility = 'team'
           WHERE state IS NULL`,
        )
        .run();
      const legacyPredicates = _db
        .prepare('SELECT DISTINCT predicate FROM facts WHERE state IS NULL')
        .all() as Array<{ predicate: string }>;
      const setClaim = _db.prepare(
        'UPDATE facts SET state = ?, injection = ? WHERE state IS NULL AND predicate = ?',
      );
      let backfilled = 0;
      let leftAsDraft = 0;
      for (const { predicate } of legacyPredicates) {
        const resolved = resolveFactPredicate(predicate);
        const state = resolved ? 'active' : 'draft';
        const injection = resolved ? resolved.injection : 'audit_only';
        const r = setClaim.run(state, injection, predicate);
        backfilled += Number(r.changes ?? 0);
        if (!resolved) leftAsDraft += Number(r.changes ?? 0);
      }
      log.info(
        `Migration: facts claim columns backfilled (${backfilled} rows; ${leftAsDraft} unregistered legacy predicates left draft + audit_only)`,
      );
    }

    // ─── D1 第 6 步：`facts.visibility` 显式默认值安全网（幂等、每次 init 跑） ──────
    //
    // 上面那次回填只在「补 facts.state 列那一次」跑。风险形态：某个库先升级过（state 列
    // 已存在）但 visibility 仍为 NULL（半升级 / 更早的迁移中断 / 手写 SQL 插过行）。
    // NULL visibility 在 `buildVisibilityPredicate` 里匹配不到任何一档 ⇒ 对所有人不可见
    // （静默消失，比「可见」更危险）。这里显式落默认值 'team'（= 历史行口径），
    // 不依赖 NULL 语义。
    //
    // 幂等：WHERE visibility IS NULL 命中 0 行时是一次 no-op；触发器 facts_no_rewrite
    // 只守结论性列，visibility 不在其 WHEN 子句里，所以这条 UPDATE 合法。
    const visBackfill = _db
      .prepare("UPDATE facts SET visibility = 'team' WHERE visibility IS NULL")
      .run();
    if (Number(visBackfill.changes ?? 0) > 0) {
      log.info(`Migration: facts.visibility NULL → 'team' backfilled (${visBackfill.changes} rows)`);
    }

    // ─── T9b ⑧：`facts.injection` 策略对账（一次性、marker 守卫） ──────────────
    //
    // 风险形态：`facts.state`/`injection` 的一次性回填只在「补列那一次」跑，取值取的是
    // **当时代码里的族策略**。如果旧版先部署并重启过，`task.*` 会被写成当时的
    // `audit_only`；而族策略改成 `prereq` 之后，评审前置按 prereq 读 ⇒ reviewer
    // 静默看不到升级前的卡证据（台账不报错，只是少了几行）。回填不可重跑（列已存在），
    // 所以纠正必须是另一次按**当前策略**重算的幂等迁移。
    //
    // 只有一个执行点（就是这里）：策略只在 TS（`resolveFactPredicate`），SQL 不写族名
    // 前缀。marker 写在 `data_migrations`（按 id 命名空间隔离 —— runner 只读写它自己
    // 注册的 id，不共享行）。marker 存在 = 已对账，**不再重算**：此后 `injection` 只有
    // 唯一写者（FactService 的 insert / backfill / reconcile），迁移后不可能自己漂移；
    // 每次启动重扫只是把「跑过迁移没有」换个说法，还要付一次全表扫描。
    // 失败路径：对账后仍不一致 ⇒ 抛错（启动失败要显式，不要带着半对账的库继续跑），
    // 修复方式 = 修好策略/数据后重跑迁移。
    {
      const markerId = 'facts-injection-policy-reconcile-2026-12-10';
      const marker = _db
        .prepare('SELECT status, processed, total FROM data_migrations WHERE id = ?')
        .get(markerId) as { status?: string; processed?: number; total?: number } | undefined;

      if (!marker) {
        const rows = _db.prepare('SELECT id, predicate, injection FROM facts').all() as Array<{
          id: string;
          predicate: string;
          injection: string | null;
        }>;
        const setInjection = _db.prepare('UPDATE facts SET injection = ? WHERE id = ?');
        const expectedOf = (predicate: string): string => {
          const resolved = resolveFactPredicate(predicate);
          // 未登记遗留谓词（dream 产物）的兜底不变：draft + audit_only，只给审计页。
          return resolved ? resolved.injection : 'audit_only';
        };
        let mismatched = 0;
        for (const row of rows) {
          const expected = expectedOf(row.predicate);
          if (row.injection !== expected) {
            setInjection.run(expected, row.id);
            mismatched += 1;
          }
        }
        // 断言：对账后不一致数必须为 0。非 0 = 迁移没成功（不是「下次再说」），抛错。
        const drift = (_db.prepare('SELECT id, predicate, injection FROM facts').all() as Array<{
          id: string;
          predicate: string;
          injection: string | null;
        }>).filter(r => r.injection !== expectedOf(r.predicate));
        if (drift.length > 0) {
          throw new Error(
            `facts injection policy reconcile failed: ${drift.length} row(s) still disagree with the predicate policy ` +
              `(first: ${drift[0]!.id} ${drift[0]!.predicate} = ${String(drift[0]!.injection)}). Fix the policy/data and re-run the migration.`,
          );
        }
        _db
          .prepare(
            "INSERT INTO data_migrations (id, status, cursor, processed, total, updated_at) " +
              "VALUES (?, 'done', 0, ?, ?, datetime('now'))",
          )
          .run(markerId, mismatched, rows.length);
        log.info(
          `Migration: facts injection policy reconciled (${mismatched} of ${rows.length} row(s) corrected)`,
        );
      } else if (marker.status !== 'done') {
        // 启动侧只读 marker，**不重算**：重算就是第二个写者（还要付全表扫描）。
        log.warn(
          `Migration: facts injection reconcile marker is '${String(marker.status)}' (expected 'done'); ` +
            'this startup does NOT recalculate facts.injection — re-run the migration to repair it.',
        );
      }
    }

    // 补列后的回填：`status_changed_at` 没有历史来源，updated_at 是最接近的诚实代理
    // （对一行从未被改动过的记录来说，它写下的时刻就是进入当前状态的时刻）。
    // 只在「这一次升级刚好补上这列」时执行 —— 重复打开库不写任何一行，
    // 也就永远不会把之后真实转移写入的值覆盖回去。
    if (addedColumns.includes('tasks.status_changed_at')) {
      const backfilled = _db
        .prepare(
          'UPDATE tasks SET status_changed_at = COALESCE(status_changed_at, updated_at) WHERE status_changed_at IS NULL'
        )
        .run();
      if (backfilled.changes > 0) {
        log.info(`Migration: backfilled status_changed_at from updated_at (${backfilled.changes} rows)`);
      }
    }

    // C10-A / C10-D：org_slug 显式 backfill —— 由 registryOrgSlug 按 id 派生
    // （`local-<hash>`），绝不从 name 推导。只在
    // 「这一次升级刚好补上这列」时执行（与上面同一次性纪律）：重复打开库
    // 不写任何一行，已声明的 slug 永远不会被覆盖。registryOrgSlug 是与
    // createOrg 共用的唯一派生点。
    if (addedColumns.includes('organizations.org_slug')) {
      const rows = _db
        .prepare('SELECT id FROM organizations WHERE org_slug IS NULL')
        .all() as Array<{ id: string }>;
      const assign = _db.prepare('UPDATE organizations SET org_slug = ? WHERE id = ?');
      for (const r of rows) assign.run(registryOrgSlug(r.id), r.id);
      if (rows.length > 0) {
        log.info(`Migration: assigned org_slug = org_<id> to ${rows.length} organisation(s) (explicit, id-based)`);
      }
    }

    // 历史 `dropped` 行的理由回填（一次性，随本次升级触发）。
    //
    // `dropped` 早已不在状态值域内，读路径归一为 `bounced`；写路径也确实停了
    // （实测末条 2026-11-13，此后为 0）。但留下的 28,633 行**全部没有 drop_reason**：
    // 它们不是「正在静默丢」，而是「丢了却没留理由」，永久不可解释。
    //
    // 回填一个诚实的标记，让「不可解释」成为可查询的事实而不是空白。不猜具体原因 ——
    // 原始理由已经不存在，编一个出来比留空更坏。
    if (addedColumns.includes('agent_decisions.source')) {
      const labelled = _db
        .prepare(
          `UPDATE mailbox_items SET drop_reason = 'legacy_unexplained'
           WHERE status = 'dropped' AND (drop_reason IS NULL OR drop_reason = '')`
        )
        .run();
      if (labelled.changes > 0) {
        log.info(`Migration: labelled legacy dropped rows without a reason (${labelled.changes} rows)`);
      }
    }

    // T9 6a：结论表的守卫与索引 —— 两者都引用 scope_kind/state 列，必须等上面的
    // ALTER 补完；放在 SCHEMA_SQL 阶段会让旧库直接 no such column。
    _db.exec(FACTS_CLAIMS_GUARDS_SQL);
    _db.exec(FACTS_CLAIM_INDEX_SQL);
    // C 缺陷（2026-12-12）+ R12-A：`ux_facts_active` 是「当前行」的唯一约束，必须排除已删行，
    // 否则「删段后再写同一 predicate」会撞 UNIQUE（已删行仍 superseded_by IS NULL）。
    // SCHEMA_SQL 里那条建的是旧谓词（旧库打开时该列还不存在），所以在这里——列迁移已补完
    // ——按库内实况幂等升级。R12-A 把它改成存量库安全的形状：
    //   · 形状判定走 pragma + 规划器可用性（P3，不再 `includes('deleted_at')` 嗅探 SQL 文本）；
    //   · 判重前置：库里已有重复「当前行」⇒ 默认跳过重建、保持可用态、结构化 warn（禁止静默删行）；
    //   · 原子重建：DROP + CREATE 收进同一 SAVEPOINT，失败回滚到「旧索引仍在」；
    //   · 降级不楔死：任一失败只 log.warn，绝不让 open 抛错。
    {
      const shape = factsActiveIndexShape(_db);
      if (shape === 'current') {
        // 已是「当前行」新谓词索引：重复打开库零动作。
      } else {
        // 判重前置（新谓词口径）：库里已有同 triple 的两条当前行 ⇒ 唯一索引建不起来。
        const dups = findDuplicateFactGroups(_db, CURRENT_FACT_ROW_PREDICATE);
        if (dups.length > 0) {
          log.warn(
            `Migration: skipped rebuilding ux_facts_active to the current-row predicate — DB already has ` +
              `${dups.length} duplicate current-row group(s) (${CURRENT_FACT_ROW_PREDICATE}); keeping DB openable, ` +
              `no rows deleted. Conflicts: ${JSON.stringify(dups.slice(0, 20))}` +
              `${dups.length > 20 ? ` …(+${dups.length - 20})` : ''}. ` +
              `Resolve duplicates explicitly to enable the unique index (audit rule #9 surfaces them in the meantime).`,
          );
        } else {
          const rebuilt = rebuildFactsActiveIndex(_db);
          if (rebuilt.ok) {
            log.info(`Migration: ux_facts_active (re)built to exclude deleted_at rows (was: ${shape})`);
          } else {
            // 原子回滚已把旧索引恢复：保持可打开态 + 可读日志，绝不 wedge。
            log.warn(
              `Migration: rebuilding ux_facts_active failed and was rolled back — keeping prior index state, ` +
                `DB stays openable: ${rebuilt.error ?? 'unknown error'}`,
            );
          }
        }
      }
    }
    // 2026-12-11 事故后加：requirements/tasks 的行被删除时必须留痕（谁删、删了哪条、当时状态）。
    // 触发器失败 ⇒ 删除被拒：宁可不删，也不要再出现一次「不知道谁删的」。
    _db.exec(ROW_DELETE_AUDIT_SQL);

    // R13-T2：dream 产物退回（裁定 = 退回 dream 流水，见卡面 / 设计文档 §2-T2）。
    // 服役库实测 82 行 memory.consolidation_suggestion（8 current + 74 superseded ·
    // 8 agents · 27 dream 窗 · 全 draft + audit_only）：写者机制已随 C9-E 方案 A 整体
    // 删除、零读点；留在结论表里 = 一份没人写的契约。dream 流水 = 活动 / 工具调用审计
    // + observation store，不依赖结论表。
    // · 守卫 = state='draft'：只退未登记的隔离产物；谓词若将来重新登记并写 active 行，保留。
    // · 留痕：上面的 facts_delete_audit 逐行落 audit_logs（载荷在内）⇒ 可复原。
    // · 幂等：第二次 open 命中 0 行。失败只降级 warn，绝不 wedge open。
    try {
      const retired = _db
        .prepare("DELETE FROM facts WHERE predicate = 'memory.consolidation_suggestion' AND state = 'draft'")
        .run();
      const retiredCount = Number(retired.changes);
      if (retiredCount > 0) {
        log.info(
          `Migration: retired ${retiredCount} dream-artifact fact row(s) back to the dream pipeline ` +
            `(predicate=memory.consolidation_suggestion, state=draft; payloads preserved in audit_logs).`,
        );
      }
    } catch (err) {
      log.warn(
        `Migration: retiring dream-artifact facts rows failed — keeping them in place, DB stays openable: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Indexes that depend on migrated columns (must run AFTER column migrations)
    _db.exec('CREATE INDEX IF NOT EXISTS idx_agent_activities_mailbox ON agent_activities(mailbox_item_id)');
    // Session metrics join work_units.address_ref (chat session id) → agent_activities →
    // agent_activity_logs. Without this index SQLite scans the multi-million-row logs
    // table for every cache-metrics request; with it the planner starts from the few
    // work units and follows indexed joins. Idempotent DDL: old and fresh DBs both get
    // it on startup without touching any rows (no one-time user_version bump needed).
    _db.exec('CREATE INDEX IF NOT EXISTS idx_work_units_address ON work_units(address_ref)');
    // 里程碑归属：按里程碑查需求（进度派生、里程碑筛选都走它）。列是迁移加上的，
    // 所以索引必须在这里建，不能写进 SCHEMA_SQL。
    _db.exec('CREATE INDEX IF NOT EXISTS idx_requirements_milestone ON requirements(milestone_id)');
    // C10-0E（G8）：agent_activities 是 append-only —— 结构上拒绝任何改写。
    // 触发器与索引同类：幂等 DDL，打开旧库时补建，不动任何数据行。
    // 「更正」是 agent_activity_logs 里新的 activity_end 事件，读侧派生当前态。
    _db.exec(`CREATE TRIGGER IF NOT EXISTS agent_activities_no_update
      BEFORE UPDATE ON agent_activities
      BEGIN SELECT RAISE(ABORT, 'agent_activities is append-only (C10-0E): corrections are new activity_end events'); END`);
    // 派生读只关心 activity_end 事件：部分索引让窗口子查询走索引而不是扫全日志表。
    _db.exec("CREATE INDEX IF NOT EXISTS idx_activity_logs_end ON agent_activity_logs(activity_id, seq DESC) WHERE type = 'activity_end'");
    // C9-B：观测四表的 `work_unit_ref` 索引。必须在列迁移之后 —— 老库在 SCHEMA_SQL
    // 阶段还没有这四列，把索引写进 SCHEMA_SQL 会让「打开旧库」直接 no such column。
    for (const table of ['agent_activities', 'agent_activity_logs', 'execution_stream_logs', 'task_logs']) {
      _db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_wu ON ${table}(work_unit_ref)`);
    }
    _db.exec('CREATE INDEX IF NOT EXISTS idx_pending_callbacks_wake ON pending_callbacks(wake_at)');
    // R9-2：到期扫描是唯一的到期判定者，按 expires_at 定位可扫的等待行（不扫全表）。
    _db.exec('CREATE INDEX IF NOT EXISTS idx_agent_subscriptions_expiry ON agent_subscriptions(expires_at)');
    _db.exec('CREATE INDEX IF NOT EXISTS idx_deliverables_source ON deliverables(source)');
    _db.exec('CREATE INDEX IF NOT EXISTS idx_deliverables_knowledge_root ON deliverables(knowledge_root)');
    // P0 原子认领：按 (agent_id, status, lease_until) 定位可回收的过期租约。
    // 依赖 mailbox_items.lease_until 列，必须在列迁移（migrations）之后创建，
    // 否则既有数据库上 openSqlite 会在 SCHEMA_SQL 阶段报 no such column 导致 storage 初始化整体失败。
    _db.exec('CREATE INDEX IF NOT EXISTS idx_mailbox_agent_lease ON mailbox_items(agent_id, status, lease_until)');
    // migrations 跑完之后才能建这条：列是新加的，旧库在上面的 ALTER 里才拥有它。
    _db.exec('CREATE INDEX IF NOT EXISTS idx_mailbox_entity ON mailbox_items(agent_id, entity_kind, entity_id)');
    // P0 幂等键：同一 agent 下 dedup_key 非空则唯一（部分唯一索引）。
    // 非空时重复投递被拒；dedup_key 为 NULL 的项不受约束（SQLite 允许多个 NULL）。
    _db.exec('CREATE UNIQUE INDEX IF NOT EXISTS uq_mailbox_agent_dedup ON mailbox_items(agent_id, dedup_key) WHERE dedup_key IS NOT NULL');
    // 第六刀 C2（V5）：同一 agent 下同一 `messageId` 至多一行 —— **幂等身份由索引裁决**，
    // 不靠调用方自觉。`message_id` 为 NULL（C2 之前的旧行）不受约束：SQLite 视 NULL 互不相等。
    // 退信行（`bounced` / `catch_all`）是「这次投递没进去」的**记录**，不是第二条消息，
    // 所以它们不参与这一约束：同一 messageId 被重复投递时，恰好一行 queued + 一条退信行。
    // 第六刀 C3：谓词从 `status <> 'bounced'` 扩为 `NOT IN ('bounced','catch_all')` ——
    // 退信行归集到概览后状态变 `catch_all`，若不排除它，同一条消息的第二次退信
    // 会撞唯一键（= 把「可重复记录的退信」判成「重复消息」）。
    // 依赖 `message_id` 列，必须在列迁移之后创建。
    _db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS uq_mailbox_agent_message ' +
        "ON mailbox_items(agent_id, message_id) WHERE message_id IS NOT NULL AND status NOT IN ('bounced','catch_all')",
    );

    // 第六刀 C1：地址绑定的两个结构对象，都依赖上面的 `address` / `revoked_at` 列，
    // 因此必须在列迁移之后创建（否则既有库会在 SCHEMA_SQL 阶段报 no such column）。
    //
    // 1) **全局**部分唯一索引：键里只有 `address`，**不含 `org_id`**（§2.8 H4）。邮箱
    //    地址是全局身份——把 org_id 放进键里，I1「一个 active 地址至多一个 target_ref」
    //    就会退化成「同地址可以绑两次」。撤销行保留 address 供审计，故谓词是
    //    `revoked_at IS NULL`；旧行 address 为 NULL，SQLite 视 NULL 互不相等，既不冲突
    //    也不需要回填。
    _db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS uq_channel_bindings_address_active ' +
        'ON channel_bindings(address) WHERE revoked_at IS NULL',
    );
    // C10-A：身份列的唯一约束，都在列迁移之后建（老库上列还不存在时建索引会报错）。
    // org_slug 全局唯一（部分索引：NULL 互不相等，未声明的组织不受约束）。
    _db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS uq_organizations_org_slug ' +
        'ON organizations(org_slug) WHERE org_slug IS NOT NULL',
    );
    // agent_alias 组织内唯一；未设置（NULL）= 无邮件地址，多个 NULL 共存。
    _db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS uq_agents_org_alias ' +
        'ON agents(org_id, agent_alias) WHERE agent_alias IS NOT NULL',
    );
    // 2) 唯一读面：地址解析（C2 的 resolve）与 `address_list` 工具都只读这个视图，
    //    不各自拼 SQL —— 一处定义「active 地址绑定长什么样」。`target_ref` 由
    //    `agent_id` 派生（`agent:<id>`），不是第二列存储：目标只有一个写者，才不会漂移。
    // C10-A：视图**重建**而不是 IF NOT EXISTS —— 老库的旧视图没有 kind 列，
    //    IF NOT EXISTS 会把旧形状永远留在老库上。视图零行，DROP VIEW 非破坏性；
    //    不 DROP 任何表/列。kind 暴露冻结闭集 {agent, role, platform}（仅元数据）。
    _db.exec('DROP VIEW IF EXISTS address_bindings');
    _db.exec(`CREATE VIEW address_bindings AS
      SELECT id,
             org_id,
             address,
             'agent:' || agent_id AS target_ref,
             agent_id,
             kind,
             revoked_at,
             created_at
        FROM channel_bindings
       WHERE address IS NOT NULL`);

    _db.exec('COMMIT');
  } catch (err) {
    // 回滚失败不能再掩盖原始错误：SQLite 可能已经自行回滚（例如 RAISE(ROLLBACK)）。
    try { _db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }

  // Diagnostics only (no behaviour change): upgrading from a much older install
  // is where the 20.7s startup outlier was observed (2026-11-28). This backfill
  // rewrites history rows and is the prime suspect, so time it explicitly and
  // log it next to the `[timing]` marks in cli/commands/start.ts.
  const executionLogBackfillT0 = Date.now();
  migrateToExecutionStreamLogs(_db);
  log.info(`[timing] execution_stream_logs backfill: ${Date.now() - executionLogBackfillT0}ms`);

  // Status unification migration: rename legacy status values
  const statusMigrations = [
    { sql: "UPDATE tasks SET status = 'pending' WHERE status = 'pending_approval'", desc: 'tasks: pending_approval → pending' },
    { sql: "UPDATE requirements SET status = 'pending' WHERE status = 'draft'", desc: 'requirements: draft → pending' },
    { sql: "UPDATE requirements SET status = 'pending' WHERE status = 'pending_review'", desc: 'requirements: pending_review → pending' },
    { sql: "UPDATE requirements SET status = 'in_progress' WHERE status = 'approved'", desc: 'requirements: approved → in_progress' },
  ];
  for (const m of statusMigrations) {
    const result = _db.prepare(m.sql).run();
    if (result.changes > 0) {
      log.info(`Status migration: ${m.desc} (${result.changes} rows)`);
    }
  }

  // One-time schema maintenance steps, gated by PRAGMA user_version so each runs
  // exactly once across upgrades — anything a user/agent deliberately sets later
  // is respected and never clobbered. Version numbering is monotonic:
  //   v1 = heartbeat interval migration
  //   v2 = purge leaked tool markup (存量清洗，仅一次；避免每次启动都对
  //        数百万行大表做 LIKE 全表扫描，曾导致启动耗时 20s+)
  //   v3 = messaging gateway data model (G1): copy legacy `integrations` rows
  //        into platform_instances / channel_bindings (docs/architecture/messaging-gateway.md §5)
  //   v4 = chat session titles: drop the fabricated 'Main' sentinel that
  //        `getOrCreateMainSession` used to write (a data-derived value compared
  //        literally by the UI). Safe to clear: a genuine user title can never be
  //        produced by the platform, and `is_main` is the real identity flag.
  const SCHEMA_MIGRATION_VERSION = 2;
  const GATEWAY_MIGRATION_VERSION = 3;
  const TITLE_SENTINEL_MIGRATION_VERSION = 4;
  const LEGACY_HEARTBEAT_DEFAULT_MS = 1800000;
  const userVersion = (_db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version ?? 0;

  if (userVersion < 1) {
    // Agents created before the coarse safety-net redesign persisted the legacy
    // 30-min default (1800000). Bump those (and only those) up to the current
    // default safety-net interval.
    const result = _db
      .prepare('UPDATE agents SET heartbeat_interval_ms = ? WHERE heartbeat_interval_ms = ?')
      .run(DEFAULT_HEARTBEAT_INTERVAL_MS, LEGACY_HEARTBEAT_DEFAULT_MS);
    if (result.changes > 0) {
      log.info(`Heartbeat migration: bumped ${result.changes} agent(s) from legacy 30m default to ${DEFAULT_HEARTBEAT_INTERVAL_MS}ms safety-net`);
    }
  }

  // DeepSeek(compat) models once streamed `<invoke name=...>` as plaintext into
  // chat/log rows; strip the markup so stale history stops showing it in the UI.
  // One-time only: the write path already strips tool noise (stripToolNoise), so
  // re-scanning multi-million-row tables on every startup is pure waste.
  if (userVersion < 2) {
    purgeLeakedToolMarkup(_db);
  }

  if (userVersion < SCHEMA_MIGRATION_VERSION) {
    _db.exec(`PRAGMA user_version = ${SCHEMA_MIGRATION_VERSION}`);
  }

  // v3 — messaging gateway data model (G1). Fail-safe by construction: a throw
  // is logged and swallowed so the app still starts and the legacy read path
  // keeps serving; `user_version` is only advanced on success, so a fixed build
  // retries on the next start. Every step is independently idempotent.
  if (userVersion < GATEWAY_MIGRATION_VERSION) {
    try {
      const stats = migrateMessagingGateway(_db);
      _db.exec(`PRAGMA user_version = ${GATEWAY_MIGRATION_VERSION}`);
      if (stats.instancesCreated > 0 || stats.bindingsCreated > 0) {
        log.info('Messaging gateway migration complete', { ...stats });
      }
    } catch (err) {
      log.error(
        'Messaging gateway migration failed — legacy read path still serves; will retry next start',
        { error: String(err) },
      );
    }
  }

  // v4 — clear the fabricated 'Main' session-title sentinel (see version note
  // above). Idempotent: only rows whose title is exactly 'Main' are touched, so
  // re-running is a no-op and real titles are never disturbed.
  //
  // Re-read the version instead of reusing the captured `userVersion`: the
  // gateway step above may have FAILED and deliberately left the version
  // unadvanced so it retries next start. Never leapfrog a failed step — only run
  // this cleanup once every earlier step has actually committed.
  const versionBeforeTitleCleanup =
    (_db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version ?? 0;
  if (
    versionBeforeTitleCleanup >= GATEWAY_MIGRATION_VERSION &&
    versionBeforeTitleCleanup < TITLE_SENTINEL_MIGRATION_VERSION
  ) {
    const result = _db
      .prepare("UPDATE chat_sessions SET title = NULL WHERE title = 'Main'")
      .run();
    if (result.changes > 0) {
      log.info(`Chat session title migration: cleared ${result.changes} fabricated 'Main' title(s)`);
    }
    _db.exec(`PRAGMA user_version = ${TITLE_SENTINEL_MIGRATION_VERSION}`);
  }

  log.info('SQLite database opened', { path: dbPath });
  return _db;
}
export function closeSqlite(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
}

/**
 * Database integrity probe (M0 of the storage plan).
 *
 * `PRAGMA quick_check` walks every b-tree and reports pages that cannot be
 * initialised. It is the only cheap way to find out that a table is damaged —
 * point lookups keep working on a corrupt database, so the app looks healthy
 * until something does a full scan (export, aggregate, retention) and throws
 * SQLITE_CORRUPT.
 *
 * Never throws: the whole point is to report the error instead of letting it
 * surface as an unexplained failure somewhere else.
 */
export interface DatabaseHealth {
  ok: boolean;
  errors: string[];
  elapsedMs: number;
}

export function quickCheckDatabase(db: DatabaseSync, maxErrors = 3): DatabaseHealth {
  const started = Date.now();
  try {
    const rows = db.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>;
    const errors = rows
      .map(r => String(Object.values(r)[0] ?? ''))
      .filter(v => v && v !== 'ok');
    return { ok: errors.length === 0, errors: errors.slice(0, maxErrors), elapsedMs: Date.now() - started };
  } catch (err) {
    return { ok: false, errors: [String(err)], elapsedMs: Date.now() - started };
  }
}

/**
 * One-time purge of leaked text-emitted tool markup from historical rows.
 *
 * DeepSeek(compat) providers once streamed `anthropic`-style `<invoke name=...>`
 * tool calls as *plaintext* directly into assistant replies. Older rows in
 * chat_messages / channel_messages / task_logs / execution_stream_logs may
 * still carry that markup, which then shows up verbatim in the UI. This strips
 * the known leak patterns (plus DSML / MiniMax fence noise) in place.
 *
 * Runs on every startup; it is idempotent (rows without the markup are left
 * untouched) and cheap because it only selects rows that contain a marker.
 */
export function purgeLeakedToolMarkup(db: DatabaseSync): void {
  // 与 provider-helpers 的 stripToolNoise 保持一致：明文工具标签一律剥离为空白，
  // 而不是替换成仍含 "invoke" 字样的占位符——那对用户依然是泄漏。
  const PATTERNS: Array<[RegExp, string]> = [
    [/<[^<>]*?invoke\s+name="[^"]*"[^<>]*>[\s\S]*?<\/[^<>]*?invoke>/gi, ' '],
    [/<[^<>]*?tool_calls>[\s\S]*?<\/[^<>]*?tool_calls>/gi, ' '],
    [/<[^<>]*?parameter\s+name="[^"]*"[^<>]*>[\s\S]*?<\/[^<>]*?parameter>/gi, ' '],
    // 未闭合的开启标签（模型在流式输出中途被截断时可能只有 `<invoke name="...">`）
    [/<[^<>]*?invoke\s+name="[^"]*"[^<>]*>/gi, ' '],
    [/<[^<>]*?parameter\s+name="[^"]*"[^<>]*>/gi, ' '],
    [/[｜|]{1,2}\s*DSML\s*[｜|]{0,2}/gi, ' '],
    [/<\](?:minimax|miniMax|MiniMax)\[>/gi, ' '],
  ];
  const strip = (input: string): string => {
    let out = input;
    for (const [re, replacement] of PATTERNS) out = out.replace(re, replacement);
    return out === input ? input : out.trim();
  };

  const TARGETS: Array<{ table: string; column: string }> = [
    { table: 'chat_messages', column: 'content' },
    { table: 'channel_messages', column: 'content' },
    { table: 'task_logs', column: 'content' },
    { table: 'execution_stream_logs', column: 'content' },
    { table: 'agent_activities', column: 'content' },
  ];

  let total = 0;
  for (const { table, column } of TARGETS) {
    try {
      // Check the table + column actually exist (older DBs / schema variants).
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) continue;
      const rows = db
        .prepare(`SELECT id, ${column} AS val FROM ${table} WHERE ${column} LIKE '%<invoke%' OR ${column} LIKE '%<parameter%' OR ${column} LIKE '%<tool_calls%' OR ${column} LIKE '%DSML%' OR ${column} LIKE '%minimax%'`)
        .all() as Array<{ id: string; val: string | null }>;
      const upd = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`);
      let changed = 0;
      for (const row of rows) {
        if (row.val === null) continue;
        const cleaned = strip(String(row.val));
        // `parameter` LIkE is broad; only update when a real leak was removed.
        if (cleaned !== String(row.val)) {
          upd.run(cleaned, row.id);
          changed++;
        }
      }
      if (changed > 0) {
        log.info('Purged leaked tool markup', { table, column, changed });
        total += changed;
      }
    } catch (err) {
      log.warn('Leak purge skipped for table', { table, column, error: String(err) });
    }
  }
  if (total > 0) log.info('Leaked tool-markup purge complete', { total });
}

/** `runInTransaction` refuses async callbacks — see the doc comment below. */
const ASYNC_TRANSACTION_MSG =
  'runInTransaction 只接受同步函数：SQLite 事务挂在连接上，无法跨 await 保持。'
  + '传入 async fn（或返回 Promise 的 fn）会让 await 之后的写入落在事务之外且永不回滚。'
  + '请在事务内完成同步写入，或自行管理 BEGIN/COMMIT。';

/**
 * Run a **synchronous** function inside a SQLite transaction (BEGIN/COMMIT/ROLLBACK).
 * Supports nesting via SAVEPOINTs. If `fn` throws, changes are rolled back.
 *
 * ## Why the async guard is load-bearing
 *
 * `node:sqlite` transactions live on the connection, not on the call stack. If
 * `fn` is `async`, its synchronous prefix runs inside the transaction but the
 * `COMMIT` fires as soon as `fn` returns its (unresolved) promise — so every
 * write after the first `await` lands in autocommit mode and is **never rolled
 * back**, even though the caller sees a rejected promise and assumes otherwise.
 * That is a silent data-integrity failure, so we refuse the call up front
 * instead of running it with the wrong semantics.
 *
 * ## Why rollback is wrapped
 *
 * SQLite rolls the transaction back on its own for `RAISE(ROLLBACK)` triggers
 * and for fatal errors such as `SQLITE_FULL` / `SQLITE_IOERR` / `SQLITE_BUSY` /
 * `SQLITE_NOMEM`. In those cases a bare `ROLLBACK` throws
 * `cannot rollback - no transaction is active` and replaces the original error,
 * leaving the caller with no idea what actually went wrong. Swallowing that
 * secondary failure keeps the first (real) error intact.
 */
export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const finish = (result: T): T => {
    // `fn` may be a non-`async` arrow that returns a promise (`() => doAsync()`);
    // the constructor check below cannot see those, so inspect the value too.
    if (
      result !== null
      && typeof result === 'object'
      && typeof (result as { then?: unknown }).then === 'function'
    ) {
      throw new TypeError(ASYNC_TRANSACTION_MSG);
    }
    return result;
  };

  if (fn.constructor?.name === 'AsyncFunction') {
    throw new TypeError(ASYNC_TRANSACTION_MSG);
  }

  /** Never let a secondary SQLite failure mask the error we are about to rethrow. */
  const swallow = (sql: string): void => {
    try {
      db.exec(sql);
    } catch {
      // Already rolled back by SQLite, or the savepoint is gone — the original
      // throw is the one that matters.
    }
  };

  const nested = db.isTransaction;
  if (nested) {
    const sp = `sp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    db.exec(`SAVEPOINT ${sp}`);
    try {
      const result = finish(fn());
      db.exec(`RELEASE ${sp}`);
      return result;
    } catch (err) {
      // `ROLLBACK TO` restores the data but does NOT remove the savepoint from
      // the stack (SQLite semantics), so it has to be released explicitly or
      // every failed nested call leaks one entry until the outer transaction ends.
      swallow(`ROLLBACK TO ${sp}`);
      swallow(`RELEASE ${sp}`);
      throw err;
    }
  }
  db.exec('BEGIN');
  try {
    const result = finish(fn());
    db.exec('COMMIT');
    return result;
  } catch (err) {
    swallow('ROLLBACK');
    throw err;
  }
}

// ─── Repo implementations ────────────────────────────────────────────────────

/**
 * org_slug 缺省值的**唯一派生点** —— `local-<hash>`（C10-A / C10-D）。
 * 只有两个调用方：createOrg（新建组织）与升级时的一次性显式 backfill。
 * 绝不从 name 推导：历史两组织同名 My Organization，name 推导必撞且不可逆。
 *
 * 为何是**合法地址段**（C10-D 变更）：占位 slug 会出现在用户看到的地址里
 * （`<local>.local-ab12cd34@markus.global`）。它如果不合法，未连 hub 的用户拿到的
 * 地址根本解析不了 —— 占位就变成噪声。改成 `local-<hash>` 后：
 * - 仍然是**占位事实**而非声明：由 id 派生、不可挑选；
 * - hub 对齐时被真 slug 覆盖（SqliteOrgRepo.bindHubOrg），已签发地址则保持不动；
 * - 人显式声明 slug 的路径不存在：slug 的唯一写者是 markus.global（全局唯一名字
 *   只能在 hub 裁决），本机只镜像。
 * hash = sha256 前 8 位：同一 orgId 恒得同一 slug（幂等），不含随机/时序成分。
 */
export function registryOrgSlug(orgId: string): string {
  return `local-${createHash('sha256').update(orgId).digest('hex').slice(0, 8)}`;
}

export class SqliteOrgRepo {
  constructor(private db: DatabaseSync) {}

  createOrg(data: {
    id: string;
    name: string;
    ownerId: string;
    plan?: string;
  }) {
    const ts = now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO organizations (id, name, owner_id, plan, settings, org_slug, created_at, updated_at)
       VALUES (?, ?, ?, ?, '{}', ?, ?, ?)`
      )
      .run(data.id, data.name, data.ownerId, data.plan ?? 'free', registryOrgSlug(data.id), ts, ts);
    return this.findOrgById(data.id)!;
  }

  /**
   * C10-D：把本地组织对齐到它在 markus.global 的身份。**hub_org_id 的唯一写者。**
   *
   * 三条纪律：
   * 1. **不替代主键**：organizations.id 不动（agents / teams / channel_bindings 全挂它）。
   *    hub_org_id 只回答「这个本地组织在 hub 上是哪个 org」——身份映射的唯一事实。
   * 2. **地址段跟 hub 走**：hub 的 slug 是全局唯一的地址段；不同步就会出现「hub 上
   *    看到的地址本机解析不了」两个世界。
   * 3. **已签发地址的组织不改 slug**：一旦有 channel_binding 指向旧 slug，改 slug 会让
   *    已发出的地址悬空。此时只记 hub_org_id，slug 留待 hub 侧裁决。
   *
   * 幂等：同一 (hubOrgId, slug) 重复调用写入相同字节，不产生第二份历史。
   */
  bindHubOrg(
    orgId: string,
    hubOrgId: string,
    hubSlug: string | null,
  ):
    | { ok: true; orgSlug: string | null; slugSkipped?: 'already_issued' | 'invalid_hub_slug' | 'conflict' }
    | { ok: false; reason: 'org_not_found' } {
    const org = this.findOrgById(orgId);
    if (!org) return { ok: false, reason: 'org_not_found' };

    let slugSkipped: 'already_issued' | 'invalid_hub_slug' | 'conflict' | undefined;
    let nextSlug = org.orgSlug;

    if (hubSlug && hubSlug !== org.orgSlug) {
      if (!checkOrgSlug(hubSlug).ok) {
        slugSkipped = 'invalid_hub_slug';
      } else if (
        this.db
          .prepare('SELECT 1 FROM channel_bindings WHERE org_id = ? AND address IS NOT NULL LIMIT 1')
          .get(orgId) !== undefined
      ) {
        // 地址已签发 —— 可绑性优先于同步（已发出的地址不能变成悬空引用）。
        slugSkipped = 'already_issued';
      } else {
        nextSlug = hubSlug;
      }
    }

    const ts = now();
    try {
      this.db
        .prepare(
          'UPDATE organizations SET hub_org_id = ?, hub_synced_at = ?, org_slug = COALESCE(?, org_slug), updated_at = ? WHERE id = ?',
        )
        .run(hubOrgId, ts, nextSlug, ts, orgId);
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // 本地另有组织占着这个 slug（hub 侧已保证唯一，只可能是本地先手写）。
      // 记下身份即可，slug 保持原值；改名只能在 hub 侧发起。
      slugSkipped = 'conflict';
      nextSlug = org.orgSlug;
      this.db
        .prepare('UPDATE organizations SET hub_org_id = ?, hub_synced_at = ?, updated_at = ? WHERE id = ?')
        .run(hubOrgId, ts, ts, orgId);
    }

    return { ok: true, orgSlug: nextSlug, ...(slugSkipped ? { slugSkipped } : {}) };
  }

  /**
   * 已签发的邮箱地址数（`org_info` / `org_list` 的读数）。
   * 只数 `address IS NOT NULL` 且未撤销的行 —— 撤销过的地址属于历史，不是「现在有几个」。
   */
  countBoundAddresses(orgId: string): number {
    const row = this.db
      .prepare(
        'SELECT COUNT(*) AS c FROM channel_bindings WHERE org_id = ? AND address IS NOT NULL AND revoked_at IS NULL',
      )
      .get(orgId) as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  }

  findOrgById(id: string) {
    const row = this.db.prepare('SELECT * FROM organizations WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this._mapOrg(row) : undefined;
  }

  listOrgs() {
    return (this.db.prepare('SELECT * FROM organizations').all() as Record<string, unknown>[]).map(
      r => this._mapOrg(r)
    );
  }

  createTeam(data: { id: string; orgId: string; name: string; description?: string }) {
    this.db
      .prepare(
        `INSERT INTO teams (id, org_id, name, description, created_at)
       VALUES (?, ?, ?, ?, ?)`
      )
      .run(data.id, data.orgId, data.name, data.description ?? null, now());
    return this.db.prepare('SELECT * FROM teams WHERE id = ?').get(data.id) as Record<
      string,
      unknown
    >;
  }

  listTeams(orgId: string) {
    return this.db.prepare('SELECT * FROM teams WHERE org_id = ?').all(orgId) as Record<
      string,
      unknown
    >[];
  }

  async updateManagerAgentId(orgId: string, managerAgentId: string | null) {
    this.db
      .prepare('UPDATE organizations SET manager_agent_id = ?, updated_at = ? WHERE id = ?')
      .run(managerAgentId, now(), orgId);
  }

  /**
   * C10-C: the single column writer for cross_org_policy. An instrument of
   * OrganizationService.setCrossOrgPolicy — the only path that may call it,
   * after a human approval and with an audit row. Not a public elevation path.
   */
  setCrossOrgPolicy(orgId: string, policy: 'observe' | 'auto') {
    this.db
      .prepare('UPDATE organizations SET cross_org_policy = ?, updated_at = ? WHERE id = ?')
      .run(policy, now(), orgId);
  }

  /**
   * C10-F: the single column writer for external_ingress. An instrument of
   * OrganizationService.setExternalIngress — the only path that may call it,
   * after a human approval and with an audit row. Not a public elevation path.
   */
  setExternalIngress(orgId: string, policy: 'off' | 'observe' | 'accept') {
    this.db
      .prepare('UPDATE organizations SET external_ingress = ?, updated_at = ? WHERE id = ?')
      .run(policy, now(), orgId);
  }

  private _mapOrg(r: Record<string, unknown>) {
    return {
      id: r['id'] as string,
      name: r['name'] as string,
      ownerId: r['owner_id'] as string,
      plan: r['plan'] as string,
      managerAgentId: r['manager_agent_id'] as string | null,
      orgSlug: (r['org_slug'] as string | null) ?? null,
      crossOrgPolicy: (r['cross_org_policy'] as string | null) ?? 'observe',
      externalIngress: (r['external_ingress'] as string | null) ?? 'off',
      hubOrgId: (r['hub_org_id'] as string | null) ?? null,
      hubSyncedAt: (r['hub_synced_at'] as string | null) ?? null,
      settings: fromJson(r['settings'] as string),
      createdAt: toDate(r['created_at'] as string),
      updatedAt: toDate(r['updated_at'] as string),
    };
  }
}

export class SqliteAgentRepo {
  constructor(private db: DatabaseSync) {}

  create(data: {
    id: string;
    name: string;
    orgId: string;
    teamId?: string;
    roleId: string;
    roleName: string;
    agentRole?: string;
    skills?: string[];
    llmConfig?: unknown;
    heartbeatIntervalMs?: number;
    /** A5: 自主档位。缺省由 DB DEFAULT 'act' 决定。 */
    autonomy?: 'observe' | 'act';
    /** D5: 信任层级。缺省 'probation' —— 新 agent 没交付过任何东西。 */
    trustLevel?: 'probation' | 'standard' | 'trusted' | 'senior';
  }) {
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO agents (id, name, org_id, team_id, role_id, role_name, agent_role, skills, llm_config, heartbeat_interval_ms, autonomy, trust_level, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        data.id,
        data.name,
        data.orgId,
        data.teamId ?? null,
        data.roleId,
        data.roleName,
        data.agentRole ?? 'worker',
        arrayToJson(data.skills),
        toJson(data.llmConfig ?? {}),
        data.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
        data.autonomy ?? 'act',
        data.trustLevel ?? 'probation',
        ts,
        ts
      );
    return this.findById(data.id)!;
  }

  findById(id: string) {
    const r = this.db.prepare('SELECT * FROM agents WHERE id = ? AND deleted_at IS NULL').get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? this._map(r) : undefined;
  }

  findByOrgId(orgId: string) {
    return (
      this.db.prepare('SELECT * FROM agents WHERE org_id = ? AND deleted_at IS NULL').all(orgId) as Record<
        string,
        unknown
      >[]
    ).map(r => this._map(r));
  }

  listAll() {
    return (this.db.prepare('SELECT * FROM agents WHERE deleted_at IS NULL').all() as Record<string, unknown>[]).map(r =>
      this._map(r)
    );
  }

  updateStatus(id: string, status: string, containerId?: string) {
    this.db
      .prepare('UPDATE agents SET status = ?, container_id = ?, updated_at = ? WHERE id = ?')
      .run(status, containerId ?? null, now(), id);
  }

  /** 记录 agent 最近一次心跳完成时间（存活证明的持久化事实源）。 */
  updateLastHeartbeat(id: string, ts: string) {
    this.db.prepare('UPDATE agents SET last_heartbeat = ?, updated_at = ? WHERE id = ?').run(ts, now(), id);
  }

  /**
   * **唯一**的 `agents.trust_level` 写者（D5）。
   *
   * 只允许 `TrustService` 调用：信任层级是「交付结果」的结论，交付结果的唯一记账点
   * 在它那三个 record* 方法里。业务层想直接提档（「先把这个 agent 设成 trusted」）
   * 就是给同一事实加第二个写者 —— 应当改为在这里补一条可审计的交付结果。
   */
  updateTrustLevel(id: string, level: string) {
    this.db.prepare('UPDATE agents SET trust_level = ?, updated_at = ? WHERE id = ?').run(level, now(), id);
  }

  updateTokens(id: string, tokensUsed: number) {
    this.db
      .prepare('UPDATE agents SET tokens_used_today = ?, updated_at = ? WHERE id = ?')
      .run(tokensUsed, now(), id);
  }

  async updateTeamId(id: string, teamId: string | null) {
    this.db.prepare('UPDATE agents SET team_id = ?, updated_at = ? WHERE id = ?').run(teamId, now(), id);
  }

  async clearTeamReferences(teamId: string) {
    this.db.prepare('UPDATE agents SET team_id = NULL, updated_at = ? WHERE team_id = ?').run(now(), teamId);
  }

  delete(id: string) {
    this.db.prepare("UPDATE agents SET deleted_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(id);
  }

  updateAvatarUrl(id: string, avatarUrl: string | null) {
    this.db.prepare('UPDATE agents SET avatar_url = ?, updated_at = ? WHERE id = ?').run(avatarUrl, now(), id);
  }

  updateConfig(id: string, data: { name?: string; agentRole?: string; skills?: unknown; llmConfig?: unknown; heartbeatIntervalMs?: number; autonomy?: 'observe' | 'act'; profile?: unknown }) {
    const sets: string[] = ['updated_at = ?'];
    const vals: SqlParams = [now()];
    if (data.name !== undefined) { sets.push('name = ?'); vals.push(data.name); }
    if (data.agentRole !== undefined) { sets.push('agent_role = ?'); vals.push(data.agentRole); }
    if (data.skills !== undefined) { sets.push('skills = ?'); vals.push(arrayToJson(data.skills)); }
    if (data.llmConfig !== undefined) { sets.push('llm_config = ?'); vals.push(toJson(data.llmConfig)); }
    if (data.heartbeatIntervalMs !== undefined) { sets.push('heartbeat_interval_ms = ?'); vals.push(data.heartbeatIntervalMs); }
    if (data.autonomy !== undefined) { sets.push('autonomy = ?'); vals.push(data.autonomy); }
    if (data.profile !== undefined) { sets.push('profile = ?'); vals.push(toJson(data.profile)); }
    vals.push(id);
    this.db.prepare(`UPDATE agents SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  private _map(r: Record<string, unknown>) {
    return {
      id: r['id'],
      name: r['name'],
      orgId: r['org_id'],
      teamId: r['team_id'],
      roleId: r['role_id'],
      roleName: r['role_name'],
      agentRole: r['agent_role'],
      // A5: 历史行经 ADD COLUMN DEFAULT 'act' 读出 'act'，与加列前行为一致。
      autonomy: (r['autonomy'] as string | null) ?? 'act',
      // D5: 历史行经 ADD COLUMN DEFAULT 'probation' 读出 'probation'（从未交付过）。
      trustLevel: (r['trust_level'] as string | null) ?? 'probation',
      status: r['status'],
      skills: arrayFromJson(r['skills'] as string),
      llmConfig: fromJson(r['llm_config'] as string),
      heartbeatIntervalMs: r['heartbeat_interval_ms'],
      containerId: r['container_id'],
      tokensUsedToday: r['tokens_used_today'],
      profile: fromJson(r['profile'] as string),
      avatarUrl: r['avatar_url'] as string | null,
      disabled: !!(r['disabled'] as number | undefined),
      lastHeartbeat: toDate(r['last_heartbeat'] as string),
      createdAt: toDate(r['created_at'] as string),
      updatedAt: toDate(r['updated_at'] as string),
    };
  }

  setDisabled(id: string, disabled: boolean) {
    this.db
      .prepare('UPDATE agents SET disabled = ?, updated_at = ? WHERE id = ?')
      .run(disabled ? 1 : 0, now(), id);
  }
}

export class SqliteTaskRepo {
  constructor(private db: DatabaseSync) {}

  async create(data: {
    id: string;
    orgId: string;
    title: string;
    description?: string;
    status?: string;
    priority?: string;
    executionMode?: string;
    assignedAgentId: string;
    reviewerId: string;
    executionRound?: number;
    requirementId?: string;
    blockedBy?: string[];
    projectId?: string;
    createdBy?: string;
    workflowRunId?: string;
    workflowStepId?: string;
    dueAt?: Date;
    taskType?: string;
    scheduleConfig?: Record<string, unknown>;
    subtasks?: unknown[];
    /** D5: 建卡时解析出的审批档位（auto/manager/human）。 */
    approvalTier?: string;
  }) {
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO tasks (id, org_id, title, description, status, priority, execution_mode, assigned_agent_id, reviewer_agent_id, reviewer_type, execution_round, subtasks, requirement_id, blocked_by, project_id, created_by, due_at, task_type, schedule_config, approval_tier, created_at, updated_at, status_changed_at, workflow_run_id, workflow_step_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        data.id,
        data.orgId,
        data.title,
        data.description ?? '',
        data.status ?? 'pending',
        data.priority ?? 'medium',
        data.executionMode ?? null,
        data.assignedAgentId,
        data.reviewerId,
        (data as any).reviewerType ?? 'agent',
        data.executionRound ?? 1,
        toJson(data.subtasks ?? []),
        data.requirementId ?? null,
        toJson(data.blockedBy ?? []),
        data.projectId ?? null,
        data.createdBy ?? null,
        data.dueAt?.toISOString() ?? null,
        data.taskType ?? 'standard',
        data.scheduleConfig ? toJson(data.scheduleConfig) : null,
        data.approvalTier ?? null,
        ts,
        ts,
        ts,
        data.workflowRunId ?? null,
        data.workflowStepId ?? null
      );
    return this.findById(data.id)!;
  }

  findById(id: string) {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? this._map(r) : undefined;
  }

  async updateStatus(id: string, status: string, updatedBy?: string, blockedReason?: 'deps' | 'hold' | 'workflow' | null) {
    const ts = now();
    const sets = ['status = ?', 'updated_at = ?'];
    const vals: SqlParams = [status, ts];
    if (updatedBy) { sets.push('updated_by = ?'); vals.push(updatedBy); }
    // 「为什么被 blocked」与 status 写在**同一条** UPDATE 里：拆成两条会让它们
    // 短暂不一致（读到「blocked 但 reason 是上一次的」）。
    // 非 blocked 状态一律清空 —— 残留 reason 会让下一次 blocked 显示上次的缘由。
    sets.push('blocked_reason = ?');
    vals.push(status === 'blocked' ? (blockedReason ?? null) : null);
    if (status === 'in_progress') {
      sets.push("started_at = CASE WHEN started_at IS NULL THEN ? ELSE started_at END");
      vals.push(ts);
    }
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      sets.push('completed_at = ?');
      vals.push(ts);
    }
    // 「何时进入当前状态」只在状态**真的变了**时推进。用 SQL 自比较（UPDATE 的
    // 右值全部取更新前的旧值）而不是把保证交给调用方：任何一次同状态写入 ——
    // 重复 settle、恢复流程、或将来有人绕过 updateTaskStatus —— 都不会让等待时钟倒退。
    sets.push('status_changed_at = CASE WHEN status = ? THEN status_changed_at ELSE ? END');
    vals.push(status, ts);
    vals.push(id);
    this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  async assign(id: string, agentId: string, updatedBy?: string) {
    if (updatedBy) {
      this.db
        .prepare(
          'UPDATE tasks SET assigned_agent_id = ?, updated_by = ?, updated_at = ? WHERE id = ?'
        )
        .run(agentId, updatedBy, now(), id);
    } else {
      this.db
        .prepare(
          'UPDATE tasks SET assigned_agent_id = ?, updated_at = ? WHERE id = ?'
        )
        .run(agentId, now(), id);
    }
  }

  async update(
    id: string,
    data: { title?: string; description?: string; priority?: string; notes?: string[]; blockedBy?: string[]; projectId?: string | null; requirementId?: string | null; scheduleConfig?: Record<string, unknown> | null; reviewerId?: string; updatedBy?: string }
  ) {
    const sets: string[] = [];
    const vals: SqlParams = [];
    if (data.title !== undefined) {
      sets.push('title = ?');
      vals.push(data.title);
    }
    if (data.description !== undefined) {
      sets.push('description = ?');
      vals.push(data.description);
    }
    if (data.priority !== undefined) {
      sets.push('priority = ?');
      vals.push(data.priority);
    }
    if (data.notes !== undefined) {
      sets.push('notes = ?');
      vals.push(toJson(data.notes));
    }
    if (data.blockedBy !== undefined) {
      sets.push('blocked_by = ?');
      vals.push(toJson(data.blockedBy));
    }
    if (data.projectId !== undefined) {
      sets.push('project_id = ?');
      vals.push(data.projectId);
    }
    if (data.requirementId !== undefined) {
      sets.push('requirement_id = ?');
      vals.push(data.requirementId);
    }
    if (data.scheduleConfig !== undefined) {
      sets.push('schedule_config = ?');
      vals.push(data.scheduleConfig ? toJson(data.scheduleConfig) : null);
    }
    if (data.reviewerId !== undefined) {
      sets.push('reviewer_agent_id = ?');
      vals.push(data.reviewerId);
    }
    if ((data as any).reviewerType !== undefined) {
      sets.push('reviewer_type = ?');
      vals.push((data as any).reviewerType);
    }
    if (data.updatedBy !== undefined) {
      sets.push('updated_by = ?');
      vals.push(data.updatedBy);
    }
    if (sets.length === 0) return;
    sets.push('updated_at = ?');
    vals.push(now());
    vals.push(id);
    this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  async updateExecutionRound(id: string, round: number) {
    this.db
      .prepare('UPDATE tasks SET execution_round = ?, updated_at = ? WHERE id = ?')
      .run(round, now(), id);
  }

  async clearForRerun(id: string, executionRound: number) {
    this.db
      .prepare('UPDATE tasks SET execution_round = ?, result = NULL, started_at = NULL, completed_at = NULL, updated_at = ? WHERE id = ?')
      .run(executionRound, now(), id);
  }

  async setResult(id: string, result: unknown) {
    this.db
      .prepare('UPDATE tasks SET result = ?, updated_at = ? WHERE id = ?')
      .run(toJson(result), now(), id);
  }

  async updateDeliverables(id: string, deliverables: unknown[]) {
    this.db
      .prepare('UPDATE tasks SET deliverables = ?, updated_at = ? WHERE id = ?')
      .run(toJson(deliverables), now(), id);
  }

  async updateCompletionSummary(id: string, summary: string) {
    this.db
      .prepare('UPDATE tasks SET completion_summary = ?, updated_at = ? WHERE id = ?')
      .run(summary, now(), id);
  }

  listByOrg(orgId: string, filters?: { status?: string; assignedAgentId?: string; projectId?: string; taskType?: string }) {
    let q = 'SELECT * FROM tasks WHERE org_id = ?';
    const vals: SqlParams = [orgId];
    if (filters?.status) {
      q += ' AND status = ?';
      vals.push(filters.status);
    }
    if (filters?.assignedAgentId) {
      q += ' AND assigned_agent_id = ?';
      vals.push(filters.assignedAgentId);
    }
    if (filters?.projectId) {
      q += ' AND project_id = ?';
      vals.push(filters.projectId);
    }
    if (filters?.taskType) {
      q += ' AND task_type = ?';
      vals.push(filters.taskType);
    }
    q += ' ORDER BY created_at DESC';
    return (this.db.prepare(q).all(...vals) as Record<string, unknown>[]).map(r => this._map(r));
  }

  listByAgent(agentId: string) {
    return (
      this.db
        .prepare('SELECT * FROM tasks WHERE assigned_agent_id = ? ORDER BY created_at DESC')
        .all(agentId) as Record<string, unknown>[]
    ).map(r => this._map(r));
  }

  async updateBlockedBy(id: string, blockedBy: string[]) {
    this.db
      .prepare('UPDATE tasks SET blocked_by = ?, updated_at = ? WHERE id = ?')
      .run(toJson(blockedBy), now(), id);
  }

  async updateSubtasks(id: string, subtasks: unknown[]) {
    this.db
      .prepare('UPDATE tasks SET subtasks = ?, updated_at = ? WHERE id = ?')
      .run(toJson(subtasks), now(), id);
  }

  async ensureExists(data: {
    id: string;
    orgId: string;
    title: string;
    description?: string;
    priority?: string;
    status?: string;
    assignedAgentId: string;
    reviewerId: string;
    executionRound?: number;
    requirementId?: string;
    projectId?: string;
    createdBy?: string;
    blockedBy?: string[];
    workflowRunId?: string;
    workflowStepId?: string;
    dueAt?: Date;
    taskType?: string;
    scheduleConfig?: Record<string, unknown>;
    subtasks?: unknown[];
  }) {
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO tasks (id, org_id, title, description, status, priority, assigned_agent_id, reviewer_agent_id, reviewer_type, execution_round, subtasks, requirement_id, blocked_by, project_id, created_by, due_at, task_type, schedule_config, created_at, updated_at, status_changed_at, workflow_run_id, workflow_step_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         status = excluded.status,
         assigned_agent_id = excluded.assigned_agent_id,
         execution_round = excluded.execution_round,
         updated_at = excluded.updated_at`
      )
      .run(
        data.id,
        data.orgId,
        data.title,
        data.description ?? '',
        data.status ?? 'pending',
        data.priority ?? 'medium',
        data.assignedAgentId,
        data.reviewerId,
        (data as any).reviewerType ?? 'agent',
        data.executionRound ?? 1,
        toJson(data.subtasks ?? []),
        data.requirementId ?? null,
        toJson(data.blockedBy ?? []),
        data.projectId ?? null,
        data.createdBy ?? null,
        data.dueAt?.toISOString() ?? null,
        data.taskType ?? 'standard',
        data.scheduleConfig ? toJson(data.scheduleConfig) : null,
        ts,
        ts,
        ts,
        data.workflowRunId ?? null,
        data.workflowStepId ?? null
      );
  }

  async delete(id: string) {
    this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
  }

  private _map(r: Record<string, unknown>) {
    return {
      id: r['id'],
      orgId: r['org_id'],
      title: r['title'],
      description: r['description'],
      status: r['status'],
      priority: r['priority'],
      executionMode: r['execution_mode'],
      assignedAgentId: r['assigned_agent_id'],
      reviewerId: r['reviewer_agent_id'],
      reviewerType: (r['reviewer_type'] as string) ?? 'agent',
      executionRound: r['execution_round'] ?? 1,
      subtasks: fromJson<unknown[]>(r['subtasks'] as string) ?? [],
      requirementId: r['requirement_id'] as string | null,
      blockedBy: arrayFromJson(r['blocked_by'] as string),
      blockedReason: (r['blocked_reason'] as string | null) ?? null,
      workflowRunId: (r['workflow_run_id'] as string | null) ?? undefined,
      workflowStepId: (r['workflow_step_id'] as string | null) ?? undefined,
      result: fromJson(r['result'] as string),
      deliverables: fromJson(r['deliverables'] as string),
      notes: fromJson(r['notes'] as string),
      projectId: r['project_id'] as string | null,
      createdBy: r['created_by'] as string | null,
      updatedBy: r['updated_by'] as string | null,
      startedAt: toDate(r['started_at'] as string),
      completedAt: toDate(r['completed_at'] as string),
      taskType: (r['task_type'] as string) ?? 'standard',
      scheduleConfig: fromJson(r['schedule_config'] as string),
      // D5: 建卡时落下的审批档位决定；本列引入前的历史卡为 NULL。
      approvalTier: (r['approval_tier'] as string | null) ?? undefined,
      completionSummary: (r['completion_summary'] as string) ?? undefined,
      createdAt: toDate(r['created_at'] as string),
      updatedAt: toDate(r['updated_at'] as string),
      statusChangedAt: toDate(r['status_changed_at'] as string),
      dueAt: toDate(r['due_at'] as string),
    };
  }
}

export class SqliteRequirementRepo {
  constructor(private db: DatabaseSync) {}

  async create(data: {
    id: string;
    orgId: string;
    title: string;
    description?: string;
    status?: string;
    priority?: string;
    source: string;
    createdBy: string;
    projectId?: string;
    milestoneId?: string;
    approvedBy?: string;
    approvedAt?: Date;
    tags?: string[];
    /** D2: 完成判据，创建时必填（服务层校验，DB 层只存）。 */
    completionCriteria?: string;
    /** D2: 受理人（人/agent，须 ≠ createdBy）。 */
    acceptor?: string;
  }) {
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO requirements (id, org_id, title, description, status, priority, source, created_by, project_id, milestone_id, approved_by, approved_at, rejected_reason, rejected_by, tags, completion_criteria, acceptor, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        data.id,
        data.orgId,
        data.title,
        data.description ?? '',
        data.status ?? 'pending',
        data.priority ?? 'medium',
        data.source,
        data.createdBy,
        data.projectId ?? null,
        data.milestoneId ?? null,
        data.approvedBy ?? null,
        data.approvedAt?.toISOString() ?? null,
        null,
        null,
        arrayToJson(data.tags),
        data.completionCriteria ?? null,
        data.acceptor ?? null,
        ts,
        ts
      );
    return this.findById(data.id)!;
  }

  findById(id: string) {
    const r = this.db.prepare('SELECT * FROM requirements WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? this._map(r) : undefined;
  }

  async updateStatus(id: string, status: string, blockedReason?: 'deps' | 'hold' | 'workflow' | null) {
    this.db
      .prepare('UPDATE requirements SET status = ?, blocked_reason = ?, updated_at = ? WHERE id = ?')
      .run(status, status === 'blocked' ? (blockedReason ?? null) : null, now(), id);
  }

  async approve(id: string, approvedBy: string) {
    const ts = now();
    this.db
      .prepare('UPDATE requirements SET status = ?, approved_by = ?, approved_at = ?, updated_at = ? WHERE id = ?')
      .run('in_progress', approvedBy, ts, ts, id);
  }

  async reject(id: string, reason: string, rejectedBy?: string) {
    this.db
      .prepare('UPDATE requirements SET status = ?, rejected_reason = ?, rejected_by = ?, updated_at = ? WHERE id = ?')
      .run('rejected', reason, rejectedBy ?? null, now(), id);
  }

  /** Clear rejection columns when resubmitting or similar. */
  async clearRejectionMetadata(id: string): Promise<void> {
    this.db
      .prepare('UPDATE requirements SET rejected_reason = NULL, rejected_by = NULL, updated_at = ? WHERE id = ?')
      .run(now(), id);
  }

  async update(
    id: string,
    data: { title?: string; description?: string; priority?: string; tags?: string[]; projectId?: string | null; milestoneId?: string | null }
  ) {
    const sets: string[] = [];
    const vals: SqlParams = [];
    if (data.title !== undefined) { sets.push('title = ?'); vals.push(data.title); }
    if (data.description !== undefined) { sets.push('description = ?'); vals.push(data.description); }
    if (data.priority !== undefined) { sets.push('priority = ?'); vals.push(data.priority); }
    if (data.tags !== undefined) { sets.push('tags = ?'); vals.push(arrayToJson(data.tags)); }
    if (data.projectId !== undefined) { sets.push('project_id = ?'); vals.push(data.projectId); }
    // `milestoneId: null` is meaningful (detach) — an explicit null must reach the column,
    // which is why the check is `!== undefined` and not truthiness.
    if (data.milestoneId !== undefined) { sets.push('milestone_id = ?'); vals.push(data.milestoneId); }
    if (sets.length === 0) return;
    sets.push('updated_at = ?');
    vals.push(now());
    vals.push(id);
    this.db.prepare(`UPDATE requirements SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  listByOrg(orgId: string, filters?: { status?: string; source?: string; projectId?: string; milestoneId?: string }) {
    let q = 'SELECT * FROM requirements WHERE org_id = ?';
    const vals: SqlParams = [orgId];
    if (filters?.status) { q += ' AND status = ?'; vals.push(filters.status); }
    if (filters?.source) { q += ' AND source = ?'; vals.push(filters.source); }
    if (filters?.projectId) { q += ' AND project_id = ?'; vals.push(filters.projectId); }
    if (filters?.milestoneId) { q += ' AND milestone_id = ?'; vals.push(filters.milestoneId); }
    q += ' ORDER BY created_at DESC';
    return (this.db.prepare(q).all(...vals) as Record<string, unknown>[]).map(r => this._map(r));
  }

  async delete(id: string) {
    this.db.prepare('DELETE FROM requirements WHERE id = ?').run(id);
  }

  /**
   * Detach every requirement of a milestone (used when the milestone is deleted).
   *
   * Returns the affected ids so the caller can update its in-memory rows in the SAME order —
   * deleting a milestone must never delete requirements (see MilestoneService.delete).
   */
  detachMilestone(milestoneId: string): string[] {
    const ids = (this.db.prepare('SELECT id FROM requirements WHERE milestone_id = ?').all(milestoneId) as Array<{ id: string }>).map(r => r.id);
    if (ids.length === 0) return ids;
    this.db
      .prepare('UPDATE requirements SET milestone_id = NULL, updated_at = ? WHERE milestone_id = ?')
      .run(now(), milestoneId);
    return ids;
  }

  async updateGoalConfig(id: string, goalConfig: Record<string, unknown> | null) {
    this.db.prepare('UPDATE requirements SET goal_config = ?, updated_at = ? WHERE id = ?')
      .run(goalConfig ? toJson(goalConfig) : null, now(), id);
  }

  listActiveGoals(orgId: string) {
    const rows = this.db.prepare(
      "SELECT * FROM requirements WHERE org_id = ? AND goal_config IS NOT NULL AND status NOT IN ('done', 'cancelled', 'rejected')"
    ).all(orgId) as Record<string, unknown>[];
    return rows.map(r => this._map(r)).filter(r => r.goalConfig?.loopEnabled);
  }

  private _map(r: Record<string, unknown>) {
    const gc = r['goal_config'] ? fromJson<Record<string, unknown>>(r['goal_config'] as string) : undefined;
    return {
      id: r['id'],
      orgId: r['org_id'],
      projectId: r['project_id'] as string | null,
      milestoneId: (r['milestone_id'] as string | null) ?? null,
      title: r['title'],
      description: r['description'],
      status: r['status'],
      // Only meaningful while blocked (a stale column on a non-blocked row must not leak).
      blockedReason: r['status'] === 'blocked' ? ((r['blocked_reason'] as string | null) ?? null) : null,
      priority: r['priority'],
      source: r['source'],
      createdBy: r['created_by'],
      approvedBy: r['approved_by'] as string | null,
      approvedAt: toDate(r['approved_at'] as string),
      rejectedReason: r['rejected_reason'] as string | null,
      rejectedBy: r['rejected_by'] as string | null,
      tags: arrayFromJson(r['tags'] as string),
      // D2: 历史需求这两列为 NULL —— 未写判据 / 未指定受理人，按缺省语义（undefined）。
      completionCriteria: (r['completion_criteria'] as string | null) ?? undefined,
      acceptor: (r['acceptor'] as string | null) ?? undefined,
      goalConfig: gc ? {
        loopEnabled: gc['loopEnabled'] === true,
        completionCriteria: (gc['completionCriteria'] as string) ?? '',
        maxIterations: (gc['maxIterations'] as number) ?? 10,
        currentIteration: (gc['currentIteration'] as number) ?? 0,
        lastCheckedAt: (gc['lastCheckedAt'] as string) ?? '',
        autoResume: gc['autoResume'] === true,
      } : undefined,
      createdAt: toDate(r['created_at'] as string),
      updatedAt: toDate(r['updated_at'] as string),
    };
  }
}

export class SqliteProjectRepo {
  constructor(private db: DatabaseSync) {}

  async create(data: {
    id: string;
    orgId: string;
    name: string;
    description?: string;
    status?: string;
    repositories?: unknown[];
    teamIds?: string[];
    governancePolicy?: unknown;
    archivePolicy?: unknown;
    reportSchedule?: unknown;
    onboardingConfig?: unknown;
    knowledgeBasePaths?: string[];
    createdBy?: string;
  }) {
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO projects (id, org_id, name, description, status, repositories, team_ids, governance_policy, archive_policy, report_schedule, onboarding_config, knowledge_base_paths, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        data.id, data.orgId, data.name, data.description ?? '',
        data.status ?? 'active',
        toJson(data.repositories ?? []), toJson(data.teamIds ?? []),
        toJson(data.governancePolicy), toJson(data.archivePolicy),
        toJson(data.reportSchedule), toJson(data.onboardingConfig),
        toJson(data.knowledgeBasePaths ?? []),
        data.createdBy ?? null,
        ts, ts
      );
    return this.findById(data.id)!;
  }

  findById(id: string) {
    const r = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this._map(r) : undefined;
  }

  async update(id: string, data: Record<string, unknown>) {
    const sets: string[] = [];
    const vals: SqlParams = [];
    const stringFields = ['name', 'description', 'status'] as const;
    const jsonFields = ['repositories', 'team_ids', 'governance_policy', 'archive_policy', 'report_schedule', 'onboarding_config', 'knowledge_base_paths'] as const;
    const fieldMap: Record<string, string> = {
      name: 'name', description: 'description', status: 'status',
      repositories: 'repositories',
      teamIds: 'team_ids', governancePolicy: 'governance_policy',
      archivePolicy: 'archive_policy', reportSchedule: 'report_schedule',
      onboardingConfig: 'onboarding_config',
      knowledgeBasePaths: 'knowledge_base_paths',
    };
    for (const [key, col] of Object.entries(fieldMap)) {
      if (data[key] !== undefined) {
        sets.push(`${col} = ?`);
        vals.push(jsonFields.includes(col as any) ? toJson(data[key]) : data[key] as SQLInputValue);
      }
    }
    if (sets.length === 0) return;
    sets.push('updated_at = ?');
    vals.push(now());
    vals.push(id);
    this.db.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  async delete(id: string) {
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  }

  listByOrg(orgId: string) {
    return (this.db.prepare('SELECT * FROM projects WHERE org_id = ? ORDER BY created_at DESC').all(orgId) as Record<string, unknown>[]).map(r => this._map(r));
  }

  listAll() {
    return (this.db.prepare('SELECT * FROM projects ORDER BY created_at DESC').all() as Record<string, unknown>[]).map(r => this._map(r));
  }

  private _map(r: Record<string, unknown>) {
    return {
      id: r['id'] as string,
      orgId: r['org_id'] as string,
      name: r['name'] as string,
      description: r['description'] as string | null,
      status: r['status'] as string,
      repositories: fromJson<unknown[]>(r['repositories'] as string) ?? [],
      teamIds: arrayFromJson(r['team_ids'] as string),
      governancePolicy: fromJson(r['governance_policy'] as string),
      archivePolicy: fromJson(r['archive_policy'] as string),
      reportSchedule: fromJson(r['report_schedule'] as string),
      onboardingConfig: fromJson(r['onboarding_config'] as string),
      knowledgeBasePaths: arrayFromJson(r['knowledge_base_paths'] as string),
      createdBy: r['created_by'] as string | null,
      createdAt: r['created_at'] as string,
      updatedAt: r['updated_at'] as string,
    };
  }
}

/** Persists audit log rows consumed by org-manager AuditService. */
export class SqliteAuditRepo {
  constructor(private db: DatabaseSync) {}

  /** Alias for {@link insert} — same row shape as `AuditLogRepository.insert`. */
  save(row: Parameters<SqliteAuditRepo['insert']>[0]): ReturnType<SqliteAuditRepo['insert']> {
    return this.insert(row);
  }

  async insert(row: {
    id: string;
    orgId: string;
    agentId?: string;
    userId?: string;
    type: string;
    action: string;
    detail?: string;
    metadata?: Record<string, unknown>;
    tokensUsed?: number;
    durationMs?: number;
    success: boolean;
    createdAt: Date;
  }): Promise<void> {
    const meta: Record<string, unknown> = {
      orgId: row.orgId,
      action: row.action,
      success: row.success,
      ...(row.metadata ? row.metadata : {}),
    };
    if (row.tokensUsed !== null && row.tokensUsed !== undefined) meta['tokensUsed'] = row.tokensUsed;
    if (row.durationMs !== null && row.durationMs !== undefined) meta['durationMs'] = row.durationMs;

    const ts = row.createdAt.toISOString();
    this.db
      .prepare(
        `INSERT INTO audit_logs (id, event_type, agent_id, user_id, details, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(row.id, row.type, row.agentId ?? null, row.userId ?? null, row.detail ?? null, toJson(meta), ts);
  }

  list(options?: {
    eventType?: string;
    agentId?: string;
    userId?: string;
    orgId?: string;
    dateRange?: { from?: Date; to?: Date };
    limit?: number;
    offset?: number;
  }): Array<{
    id: string;
    eventType: string;
    agentId: string | null;
    userId: string | null;
    details: string | null;
    metadata: Record<string, unknown>;
    createdAt: string;
  }> {
    const clauses: string[] = [];
    const params: SqlParams = [];
    if (options?.eventType) {
      clauses.push('event_type = ?');
      params.push(options.eventType);
    }
    if (options?.agentId) {
      clauses.push('agent_id = ?');
      params.push(options.agentId);
    }
    if (options?.userId) {
      clauses.push('user_id = ?');
      params.push(options.userId);
    }
    if (options?.orgId) {
      clauses.push(`json_extract(metadata, '$.orgId') = ?`);
      params.push(options.orgId);
    }
    if (options?.dateRange?.from) {
      clauses.push('created_at >= ?');
      params.push(options.dateRange.from.toISOString());
    }
    if (options?.dateRange?.to) {
      clauses.push('created_at <= ?');
      params.push(options.dateRange.to.toISOString());
    }
    let q = 'SELECT id, event_type, agent_id, user_id, details, metadata, created_at FROM audit_logs';
    if (clauses.length) q += ' WHERE ' + clauses.join(' AND ');
    q += ' ORDER BY created_at DESC';
    const limit = Math.min(Math.max(options?.limit ?? 100, 1), 1000);
    const offset = Math.max(options?.offset ?? 0, 0);
    q += ' LIMIT ? OFFSET ?';
    params.push(limit, offset);
    const rows = this.db.prepare(q).all(...params) as Record<string, unknown>[];
    return rows.map(r => ({
      id: r['id'] as string,
      eventType: r['event_type'] as string,
      agentId: r['agent_id'] as string | null,
      userId: r['user_id'] as string | null,
      details: r['details'] as string | null,
      metadata: (fromJson(r['metadata'] as string) as Record<string, unknown>) ?? {},
      createdAt: r['created_at'] as string,
    }));
  }
}

export class SqliteTaskLogRepo {
  constructor(private db: DatabaseSync) {}

  async append(data: {
    taskId: string;
    agentId: string;
    seq: number;
    type: string;
    content: string;
    metadata?: unknown;
    executionRound?: number;
    /** C9-B：这一行属于哪一轮（调用方给的是它已持有的身份，不反推）。 */
    workUnitRef?: string | null;
  }) {
    const id = generateId('tlog');
    const ts = now();
    this.db
      .prepare(
        'INSERT INTO task_logs (id, task_id, agent_id, seq, type, content, metadata, work_unit_ref, execution_round, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        id,
        data.taskId,
        data.agentId,
        data.seq,
        data.type,
        data.content,
        projectJson(toJson(data.metadata ?? {})),
        data.workUnitRef ?? null,
        data.executionRound ?? 1,
        ts
      );
    return {
      id,
      taskId: data.taskId,
      agentId: data.agentId,
      seq: data.seq,
      type: data.type,
      content: data.content,
      metadata: data.metadata ?? {},
      executionRound: data.executionRound ?? 1,
      createdAt: new Date(ts),
    };
  }

  async getMaxSeq(taskId: string): Promise<number> {
    const row = this.db.prepare('SELECT MAX(seq) as maxSeq FROM task_logs WHERE task_id = ?').get(taskId) as { maxSeq: number | null } | undefined;
    return row?.maxSeq ?? -1;
  }

  getByTask(taskId: string) {
    return (
      this.db
        .prepare('SELECT * FROM task_logs WHERE task_id = ? ORDER BY seq ASC')
        .all(taskId) as Record<string, unknown>[]
    ).map(r => ({
      id: r['id'] as string,
      taskId: r['task_id'] as string,
      agentId: r['agent_id'] as string,
      seq: r['seq'] as number,
      type: r['type'] as string,
      content: r['content'] as string,
      metadata: fromJson(r['metadata'] as string),
      executionRound: (r['execution_round'] as number) ?? 1,
      createdAt: toDate(r['created_at'] as string)!,
    }));
  }

  getByTaskRound(taskId: string, round: number) {
    return (
      this.db
        .prepare('SELECT * FROM task_logs WHERE task_id = ? AND execution_round = ? ORDER BY seq ASC')
        .all(taskId, round) as Record<string, unknown>[]
    ).map(r => ({
      id: r['id'] as string,
      taskId: r['task_id'] as string,
      agentId: r['agent_id'] as string,
      seq: r['seq'] as number,
      type: r['type'] as string,
      content: r['content'] as string,
      metadata: fromJson(r['metadata'] as string),
      executionRound: (r['execution_round'] as number) ?? 1,
      createdAt: toDate(r['created_at'] as string)!,
    }));
  }

  getRoundsSummary(taskId: string) {
    return (
      this.db
        .prepare(`
          SELECT
            execution_round as round,
            COUNT(*) as log_count,
            SUM(CASE WHEN type = 'tool_end' THEN 1 ELSE 0 END) as tool_count,
            MIN(created_at) as first_at,
            MAX(created_at) as last_at,
            MAX(CASE WHEN type = 'status' AND content IN ('completed','failed','cancelled','execution_finished') THEN content ELSE NULL END) as terminal_status
          FROM task_logs
          WHERE task_id = ?
          GROUP BY execution_round
          ORDER BY execution_round ASC
        `)
        .all(taskId) as Record<string, unknown>[]
    ).map(r => ({
      round: (r['round'] as number) ?? 1,
      logCount: (r['log_count'] as number) ?? 0,
      toolCount: (r['tool_count'] as number) ?? 0,
      firstAt: r['first_at'] as string,
      lastAt: r['last_at'] as string,
      status: (r['terminal_status'] as string) ?? 'running',
    }));
  }

  deleteByTask(taskId: string) {
    this.db.prepare('DELETE FROM task_logs WHERE task_id = ?').run(taskId);
  }
}

export class SqliteTaskCommentRepo {
  constructor(private db: DatabaseSync) {}

  async add(data: {
    taskId: string;
    authorId: string;
    authorName: string;
    authorType: string;
    content: string;
    attachments?: unknown[];
    mentions?: string[];
    activityId?: string;
    replyToId?: string;
  }) {
    const id = generateId('tc');
    const ts = now();
    this.db
      .prepare(
        'INSERT INTO task_comments (id, task_id, author_id, author_name, author_type, content, attachments, mentions, activity_id, reply_to_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(id, data.taskId, data.authorId, data.authorName, data.authorType, data.content, toJson(data.attachments ?? []), toJson(data.mentions ?? []), data.activityId ?? null, data.replyToId ?? null, ts);
    return {
      id,
      taskId: data.taskId,
      authorId: data.authorId,
      authorName: data.authorName,
      authorType: data.authorType,
      content: data.content,
      attachments: data.attachments ?? [],
      mentions: data.mentions ?? [],
      activityId: data.activityId,
      replyToId: data.replyToId,
      createdAt: new Date(ts),
    };
  }

  getByTask(taskId: string) {
    return (
      this.db
        .prepare(
          `SELECT c.*, r.author_name AS reply_to_author, SUBSTR(r.content, 1, 120) AS reply_to_content
           FROM task_comments c LEFT JOIN task_comments r ON c.reply_to_id = r.id
           WHERE c.task_id = ? ORDER BY c.created_at ASC`
        )
        .all(taskId) as Record<string, unknown>[]
    ).map(r => ({
      id: r['id'] as string,
      taskId: r['task_id'] as string,
      authorId: r['author_id'] as string,
      authorName: r['author_name'] as string,
      authorType: r['author_type'] as string,
      content: r['content'] as string,
      attachments: fromJson(r['attachments'] as string),
      mentions: arrayFromJson(r['mentions'] as string),
      activityId: r['activity_id'] as string | undefined,
      replyToId: (r['reply_to_id'] as string) ?? undefined,
      replyToAuthor: (r['reply_to_author'] as string) ?? undefined,
      replyToContent: (r['reply_to_content'] as string) ?? undefined,
      createdAt: toDate(r['created_at'] as string)!,
    }));
  }

  deleteByTask(taskId: string) {
    this.db.prepare('DELETE FROM task_comments WHERE task_id = ?').run(taskId);
  }
}

/**
 * Milestones (里程碑) — a project-owned checkpoint that groups requirements.
 *
 * The repo stores facts only: no progress, no status. Completion is derived by
 * `MilestoneService.progressOf` (single definition), so there is nothing here that can go
 * stale when a requirement changes status.
 */
export class SqliteMilestoneRepo {
  constructor(private db: DatabaseSync) {}

  async create(data: {
    id: string;
    orgId: string;
    projectId: string;
    name: string;
    description?: string;
    dueDate?: string | null;
    createdBy?: string;
  }) {
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO milestones (id, org_id, project_id, name, description, due_date, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        data.id,
        data.orgId,
        data.projectId,
        data.name,
        data.description ?? '',
        data.dueDate ?? null,
        data.createdBy ?? null,
        ts,
        ts
      );
    return this.findById(data.id)!;
  }

  findById(id: string) {
    const r = this.db.prepare('SELECT * FROM milestones WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this._map(r) : undefined;
  }

  async update(id: string, data: { name?: string; description?: string; dueDate?: string | null }) {
    const sets: string[] = [];
    const vals: SqlParams = [];
    if (data.name !== undefined) { sets.push('name = ?'); vals.push(data.name); }
    if (data.description !== undefined) { sets.push('description = ?'); vals.push(data.description); }
    // `dueDate: null` = clear the deadline — an explicit null must reach the column, so the
    // check is `!== undefined` rather than truthiness.
    if (data.dueDate !== undefined) { sets.push('due_date = ?'); vals.push(data.dueDate); }
    if (sets.length === 0) return;
    sets.push('updated_at = ?');
    vals.push(now());
    vals.push(id);
    this.db.prepare(`UPDATE milestones SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  async delete(id: string) {
    this.db.prepare('DELETE FROM milestones WHERE id = ?').run(id);
  }

  listByProject(projectId: string) {
    return (this.db
      .prepare('SELECT * FROM milestones WHERE project_id = ? ORDER BY created_at ASC')
      .all(projectId) as Record<string, unknown>[]).map(r => this._map(r));
  }

  listByOrg(orgId: string) {
    return (this.db
      .prepare('SELECT * FROM milestones WHERE org_id = ? ORDER BY created_at ASC')
      .all(orgId) as Record<string, unknown>[]).map(r => this._map(r));
  }

  private _map(r: Record<string, unknown>) {
    return {
      id: r['id'] as string,
      orgId: r['org_id'] as string,
      projectId: r['project_id'] as string,
      name: r['name'] as string,
      description: (r['description'] as string | null) ?? '',
      dueDate: (r['due_date'] as string | null) ?? null,
      createdBy: (r['created_by'] as string | null) ?? undefined,
      createdAt: toDate(r['created_at'] as string),
      updatedAt: toDate(r['updated_at'] as string),
    };
  }
}

export class SqliteRequirementCommentRepo {
  constructor(private db: DatabaseSync) {}

  async add(data: {
    requirementId: string;
    authorId: string;
    authorName: string;
    authorType: string;
    content: string;
    attachments?: unknown[];
    mentions?: string[];
    activityId?: string;
    replyToId?: string;
  }) {
    const id = generateId('rc');
    const ts = now();
    this.db
      .prepare(
        'INSERT INTO requirement_comments (id, requirement_id, author_id, author_name, author_type, content, attachments, mentions, activity_id, reply_to_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(id, data.requirementId, data.authorId, data.authorName, data.authorType, data.content, toJson(data.attachments ?? []), toJson(data.mentions ?? []), data.activityId ?? null, data.replyToId ?? null, ts);
    return {
      id,
      requirementId: data.requirementId,
      authorId: data.authorId,
      authorName: data.authorName,
      authorType: data.authorType,
      content: data.content,
      attachments: data.attachments ?? [],
      mentions: data.mentions ?? [],
      activityId: data.activityId,
      replyToId: data.replyToId,
      createdAt: new Date(ts),
    };
  }

  getByRequirement(requirementId: string) {
    return (
      this.db
        .prepare(
          `SELECT c.*, r.author_name AS reply_to_author, SUBSTR(r.content, 1, 120) AS reply_to_content
           FROM requirement_comments c LEFT JOIN requirement_comments r ON c.reply_to_id = r.id
           WHERE c.requirement_id = ? ORDER BY c.created_at ASC`
        )
        .all(requirementId) as Record<string, unknown>[]
    ).map(r => ({
      id: r['id'] as string,
      requirementId: r['requirement_id'] as string,
      authorId: r['author_id'] as string,
      authorName: r['author_name'] as string,
      authorType: r['author_type'] as string,
      content: r['content'] as string,
      attachments: fromJson(r['attachments'] as string),
      mentions: arrayFromJson(r['mentions'] as string),
      activityId: r['activity_id'] as string | undefined,
      replyToId: (r['reply_to_id'] as string) ?? undefined,
      replyToAuthor: (r['reply_to_author'] as string) ?? undefined,
      replyToContent: (r['reply_to_content'] as string) ?? undefined,
      createdAt: toDate(r['created_at'] as string)!,
    }));
  }

  deleteByRequirement(requirementId: string) {
    this.db.prepare('DELETE FROM requirement_comments WHERE requirement_id = ?').run(requirementId);
  }
}

export class SqliteChatSessionRepo {
  constructor(private db: DatabaseSync) {}

  createSession(agentId: string, userId?: string) {
    const id = generateId('cs');
    const ts = now();
    this.db
      .prepare(
        'INSERT INTO chat_sessions (id, agent_id, user_id, created_at, last_message_at) VALUES (?,?,?,?,?)'
      )
      .run(id, agentId, userId ?? null, ts, ts);
    return {
      id,
      agentId,
      userId: userId ?? null,
      title: null,
      isMain: false,
      createdAt: new Date(ts),
      lastMessageAt: new Date(ts),
    };
  }

  getOrCreateMainSession(agentId: string, userId?: string) {
    const existing = userId
      ? this.db.prepare('SELECT * FROM chat_sessions WHERE agent_id = ? AND user_id = ? AND is_main = 1 LIMIT 1').get(agentId, userId)
      : this.db.prepare('SELECT * FROM chat_sessions WHERE agent_id = ? AND is_main = 1 LIMIT 1').get(agentId);
    if (existing) return this._mapSession(existing as Record<string, unknown>);
    // Promote the oldest existing session for this user to main
    const oldest = userId
      ? this.db.prepare('SELECT * FROM chat_sessions WHERE agent_id = ? AND user_id = ? ORDER BY created_at ASC LIMIT 1').get(agentId, userId)
      : this.db.prepare('SELECT * FROM chat_sessions WHERE agent_id = ? ORDER BY created_at ASC LIMIT 1').get(agentId);
    if (oldest) {
      const row = oldest as Record<string, unknown>;
      // Promoting a session to "main" must NOT invent a title: `is_main` already
      // carries that identity, and the old code wrote the literal 'Main' here —
      // a data-derived sentinel that then leaked into UI string comparisons
      // (`titled !== 'Main'`). Leave the title exactly as it was.
      this.db.prepare('UPDATE chat_sessions SET is_main = 1 WHERE id = ?')
        .run(row['id'] as string);
      row['is_main'] = 1;
      return this._mapSession(row);
    }
    const id = generateId('cs');
    const ts = now();
    this.db
      .prepare('INSERT INTO chat_sessions (id, agent_id, user_id, title, is_main, created_at, last_message_at) VALUES (?,?,?,?,1,?,?)')
      .run(id, agentId, userId ?? null, null, ts, ts);
    return { id, agentId, userId: userId ?? null, title: null, isMain: true, createdAt: new Date(ts), lastMessageAt: new Date(ts) };
  }

  getSessionsByAgent(agentId: string, limit = 50, userId?: string) {
    if (userId) {
      return (
        this.db
          .prepare(
            'SELECT * FROM chat_sessions WHERE agent_id = ? AND user_id = ? ORDER BY is_main DESC, last_message_at DESC LIMIT ?'
          )
          .all(agentId, userId, limit) as Record<string, unknown>[]
      ).map(r => this._mapSession(r));
    }
    return (
      this.db
        .prepare(
          'SELECT * FROM chat_sessions WHERE agent_id = ? ORDER BY is_main DESC, last_message_at DESC LIMIT ?'
        )
        .all(agentId, limit) as Record<string, unknown>[]
    ).map(r => this._mapSession(r));
  }

  hasAnySessions(userId: string): boolean {
    const r = this.db
      .prepare('SELECT 1 FROM chat_sessions WHERE user_id = ? LIMIT 1')
      .get(userId);
    return r !== null && r !== undefined;
  }

  getSession(sessionId: string) {
    const r = this.db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(sessionId) as
      | Record<string, unknown>
      | undefined;
    return r ? this._mapSession(r) : null;
  }

  /** Rename a chat session (used by agent session_rename tool + UI edit). Returns the updated row or null. */
  updateTitle(sessionId: string, title: string) {
    const clean = String(title ?? '').trim();
    if (!clean) return null;
    this.db
      .prepare('UPDATE chat_sessions SET title = ? WHERE id = ?')
      .run(clean.slice(0, 120), sessionId);
    const r = this.db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(sessionId) as
      | Record<string, unknown>
      | undefined;
    return r ? this._mapSession(r) : null;
  }

  updateLastMessage(sessionId: string, title?: string) {
    if (title) {
      this.db.prepare('UPDATE chat_sessions SET title = ? WHERE id = ?').run(title, sessionId);
    }
    this._advanceLastMessage(sessionId, now());
  }

  /**
   * The ONLY point that writes `chat_sessions.last_message_at`.
   *
   * The value is DERIVED from a session's newest message, so it may only move
   * forward: a late or backfilled write must never drag a session's activity
   * backwards (that would silently reorder the session list and resurrect
   * "new message" flags). Values are ISO-8601 UTC strings from now(), so `<`
   * on TEXT is chronological.
   */
  private _advanceLastMessage(sessionId: string, ts: string) {
    this.db
      .prepare('UPDATE chat_sessions SET last_message_at = ? WHERE id = ? AND last_message_at < ?')
      .run(ts, sessionId, ts);
  }

  deleteSession(sessionId: string) {
    this.db.prepare('DELETE FROM chat_sessions WHERE id = ?').run(sessionId);
  }

  appendMessage(
    sessionId: string,
    agentId: string,
    role: string,
    content: string,
    tokensUsed?: number,
    metadata?: unknown,
    /**
     * 调用方铸的消息 id（= 该行的主键）。
     *
     * 为什么要允许外部给：客户端已经渲染了一个乐观气泡，它必须与服务端落库的行
     * **出生即同一身份**；否则只能事后靠「相邻启发式」对账，每次对不上就是一个重复气泡。
     * 不传则完全走旧行为（本层自己铸 `cm_*`）—— 所以这是向后兼容的可选参数。
     */
    messageId?: string,
    /** Optional preserved timestamp for copied branch messages (defaults to now). */
    createdAt?: string,
  ) {
    const id = messageId ?? generateId('cm');
    const ts = createdAt ?? now();
    this.db
      .prepare(
        'INSERT INTO chat_messages (id, session_id, agent_id, role, content, metadata, tokens_used, created_at) VALUES (?,?,?,?,?,?,?,?)'
      )
      .run(
        id,
        sessionId,
        agentId,
        role,
        content,
        metadata ? projectJson(toJson(metadata)) : null,
        tokensUsed ?? 0,
        ts
      );
    // A session's last activity is DERIVED from its newest message, so recompute it here
    // at the single write point, using the message's own timestamp. Previously only some
    // callers remembered to do it (title-setting paths, cli), so a plain user message
    // left `last_message_at` minutes behind — session ordering / "new message" flags
    // lagged even though the message was already stored.
    this._advanceLastMessage(sessionId, ts);
    return {
      id,
      sessionId,
      agentId,
      role,
      content,
      metadata: metadata ?? null,
      tokensUsed: tokensUsed ?? 0,
      createdAt: new Date(ts),
    };
  }

  /**
   * Upsert the in-flight assistant bubble for a streaming turn.
   * Continues the SAME turn in place so refresh / partial / final persist does not
   * stack duplicate rows.
   *
   * 身份判据是 `streamId`，不是 `isStreaming`。
   *
   * `isStreaming` 是**存活声明**，权威在 ActiveStreamRegistry，DB 里的值恒为
   * false（断连快照不再写 true）。拿它兼做身份用，一旦存活语义被收走，upsert
   * 就退化成 append —— 一个回合长出多条 assistant 行（这正是历史上「重连一次
   * 多一个气泡」的根源）。身份必须用身份字段回答。
   *
   * 兼容旧行：历史数据里可能仍带 isStreaming:true，同样按同一轮续写处理。
   */
  upsertStreamingAssistantMessage(
    sessionId: string,
    agentId: string,
    content: string,
    tokensUsed?: number,
    metadata?: unknown,
    /** 调用方铸的 assistant 消息 id。给了就**按 id 定位**那一行，不再猜「最新一条」。 */
    messageId?: string,
  ) {
    // 有明确身份时，定位方式只能是 id —— 「最新一条 assistant 行」在同一次重连里
    // 可能就是上一个回合的行，猜错的代价是覆盖历史内容（不可逆）。
    if (messageId) {
      const existing = this.db
        .prepare('SELECT id FROM chat_messages WHERE id = ? AND session_id = ?')
        .get(messageId, sessionId) as { id: string } | undefined;
      if (existing) {
        const ts = now();
        this.db
          .prepare(
            `UPDATE chat_messages
             SET content = ?, metadata = ?, tokens_used = ?, created_at = created_at
             WHERE id = ?`,
          )
          .run(content, metadata ? toJson(metadata) : null, tokensUsed ?? 0, messageId);
        return {
          id: messageId,
          sessionId,
          agentId,
          role: 'assistant',
          content,
          metadata: metadata ?? null,
          tokensUsed: tokensUsed ?? 0,
          createdAt: new Date(ts),
        };
      }
      return this.appendMessage(sessionId, agentId, 'assistant', content, tokensUsed, metadata, messageId);
    }

    const row = this.db
      .prepare(
        `SELECT id, metadata, created_at FROM chat_messages
         WHERE session_id = ? AND role = 'assistant'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(sessionId) as { id: string; metadata: string | null; created_at: string } | undefined;

    let sameTurn = false;
    if (row?.metadata) {
      try {
        const prev = JSON.parse(row.metadata) as { isStreaming?: boolean; streamId?: string };
        const incomingStreamId = (metadata as { streamId?: string } | undefined)?.streamId;
        sameTurn = !!incomingStreamId && prev.streamId === incomingStreamId;
        // 不再用 `isStreaming` 当兼容兼身份。
        //
        // 它是一个**存活语义**，不是身份，本层已将它交还 ActiveStreamRegistry
        // （生产端从 23c69aa4 起不再写 true）。残留的 true 只能是旧数据。
        //
        // 旧实现用 `prev.isStreaming === true` 兜底，本意是「别让它退化成 append，
        // 免得多一个气泡」。但两个错误的代价不对等：
        //   · 走了这个兜底 → 新回合可能被写进一条**历史行**，覆盖掉它的内容；
        //   · 不走这个兜底 → 最多多一个气泡。
        // append 是有损的，但覆盖是不可逆的。所以退回到代价更轻的那侧，
        // 而不是加一个时间窗口去猜「多旧算旧」。
      } catch {
        sameTurn = false;
      }
    }

    if (row && sameTurn) {
      const ts = now();
      this.db
        .prepare(
          `UPDATE chat_messages
           SET content = ?, metadata = ?, tokens_used = ?, created_at = created_at
           WHERE id = ?`,
        )
        .run(content, metadata ? toJson(metadata) : null, tokensUsed ?? 0, row.id);
      return {
        id: row.id,
        sessionId,
        agentId,
        role: 'assistant',
        content,
        metadata: metadata ?? null,
        tokensUsed: tokensUsed ?? 0,
        createdAt: new Date(ts),
      };
    }

    return this.appendMessage(sessionId, agentId, 'assistant', content, tokensUsed, metadata);
  }

  updateSessionMetadata(sessionId: string, metadata: Record<string, unknown> | null): void {
    this.db
      .prepare('UPDATE chat_sessions SET metadata = ? WHERE id = ?')
      .run(metadata ? toJson(metadata) : null, sessionId);
  }

  getSessionMetadata(sessionId: string): Record<string, unknown> | null {
    const row = this.db
      .prepare('SELECT metadata FROM chat_sessions WHERE id = ?')
      .get(sessionId) as { metadata: string | null } | undefined;
    if (!row?.metadata) return null;
    try {
      return (JSON.parse(row.metadata) as Record<string, unknown>) ?? null;
    } catch {
      return null;
    }
  }

  getMessages(sessionId: string, limit = 50, before?: string) {
    let q = 'SELECT * FROM chat_messages WHERE session_id = ?';
    const vals: SqlParams = [sessionId];
    if (before) {
      q += ' AND created_at < ?';
      vals.push(before);
    }
    q += ' ORDER BY created_at DESC LIMIT ?';
    vals.push(limit + 1);
    const rows = (this.db.prepare(q).all(...vals) as Record<string, unknown>[]).map(r =>
      this._mapMsg(r)
    );
    const hasMore = rows.length > limit;
    return { messages: rows.slice(0, limit).reverse(), hasMore };
  }

  /**
   * Fetch ONE message with its full, unclipped metadata.
   * Used by the chat detail endpoint: history pages ship a lean view, and the
   * full execution trace (tool args/results/thinking) is loaded only when the
   * user expands a block.
   */
  getMessage(sessionId: string, messageId: string) {
    const row = this.db
      .prepare('SELECT * FROM chat_messages WHERE id = ? AND session_id = ?')
      .get(messageId, sessionId) as Record<string, unknown> | undefined;
    return row ? this._mapMsg(row) : null;
  }

  getMessageCount(sessionId: string): number {
    const r = this.db
      .prepare('SELECT COUNT(*) as cnt FROM chat_messages WHERE session_id = ?')
      .get(sessionId) as { cnt: number };
    return r.cnt;
  }

  /**
   * 分页 + 时间范围过滤列出某 agent 的 session。
   * 时间过滤基于 last_message_at（ISO 字符串）；按 last_message_at DESC（最新在前）。
   */
  listSessionsPaginated(agentId: string, opts: {
    since?: string;
    until?: string;
    userId?: string;
    page?: number;
    pageSize?: number;
  }): {
    sessions: ReturnType<SqliteChatSessionRepo['_mapSession']>[];
    total: number;
    page: number;
    pageSize: number;
    hasMore: boolean;
  } {
    const page = Math.max(1, Math.trunc(opts.page ?? 1) || 1);
    const pageSize = Math.min(Math.max(1, Math.trunc(opts.pageSize ?? 20) || 20), 50);

    const where: string[] = ['agent_id = ?'];
    const vals: SqlParams = [agentId];
    if (opts.userId) { where.push('user_id = ?'); vals.push(opts.userId); }
    if (opts.since) { where.push('last_message_at >= ?'); vals.push(opts.since); }
    if (opts.until) { where.push('last_message_at <= ?'); vals.push(opts.until); }
    const whereSql = where.join(' AND ');

    const countRow = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM chat_sessions WHERE ${whereSql}`)
      .get(...vals) as { cnt: number };
    const total = countRow.cnt;

    const offset = (page - 1) * pageSize;
    const rows = this.db
      .prepare(
        `SELECT * FROM chat_sessions WHERE ${whereSql} ORDER BY is_main DESC, last_message_at DESC LIMIT ? OFFSET ?`
      )
      .all(...vals, pageSize, offset) as Record<string, unknown>[];

    const sessions = rows.map(r => this._mapSession(r));
    return {
      sessions,
      total,
      page,
      pageSize,
      hasMore: offset + sessions.length < total,
    };
  }

  /**
   * 分页 + 时间范围过滤取某 session 的消息（正序，旧→新），带 total。
   */
  listMessagesPaginated(sessionId: string, opts: {
    since?: string;
    until?: string;
    page?: number;
    pageSize?: number;
  }): {
    messages: ReturnType<SqliteChatSessionRepo['_mapMsg']>[];
    total: number;
    page: number;
    pageSize: number;
    hasMore: boolean;
  } {
    const page = Math.max(1, Math.trunc(opts.page ?? 1) || 1);
    const pageSize = Math.min(Math.max(1, Math.trunc(opts.pageSize ?? 50) || 50), 100);

    const where: string[] = ['session_id = ?'];
    const vals: SqlParams = [sessionId];
    if (opts.since) { where.push('created_at >= ?'); vals.push(opts.since); }
    if (opts.until) { where.push('created_at <= ?'); vals.push(opts.until); }
    const whereSql = where.join(' AND ');

    const countRow = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM chat_messages WHERE ${whereSql}`)
      .get(...vals) as { cnt: number };
    const total = countRow.cnt;

    const offset = (page - 1) * pageSize;
    // 正序：先取整段 asc，再按 offset 切片
    const rows = this.db
      .prepare(
        `SELECT * FROM chat_messages WHERE ${whereSql} ORDER BY created_at ASC`
      )
      .all(...vals) as Record<string, unknown>[];
    const pageRows = rows.slice(offset, offset + pageSize);

    return {
      messages: pageRows.map(r => this._mapMsg(r)),
      total,
      page,
      pageSize,
      hasMore: offset + pageRows.length < total,
    };
  }

  /**
   * 统计某 session 中某 agent 发出的消息数（用于"参与"权限判定）。
   */
  countMessagesByAgent(sessionId: string, agentId: string): number {
    const r = this.db
      .prepare(
        'SELECT COUNT(*) as cnt FROM chat_messages WHERE session_id = ? AND agent_id = ?'
      )
      .get(sessionId, agentId) as { cnt: number };
    return r.cnt;
  }

  /**
   * Remove only the last assistant message from a session (for resume).
   * Returns the deleted message's content and metadata so the caller can
   * reconstruct a trimmed version for the LLM context.
   */
  deleteLastAssistantMessage(sessionId: string): { content: string; metadata?: Record<string, unknown> } | null {
    const row = this.db.prepare(
      'SELECT id, content, metadata FROM chat_messages WHERE session_id = ? AND role = ? ORDER BY created_at DESC LIMIT 1'
    ).get(sessionId, 'assistant') as Record<string, unknown> | undefined;
    if (!row) return null;
    const id = row['id'] as string;
    const content = row['content'] as string;
    const rawMeta = row['metadata'] as string | null;
    this.db.prepare('DELETE FROM chat_messages WHERE id = ?').run(id);
    return { content, metadata: rawMeta ? JSON.parse(rawMeta) : undefined };
  }

  /** Delete a single chat message by id (e.g. undo a merged follow-up persist). */
  deleteMessage(messageId: string): boolean {
    const result = this.db.prepare('DELETE FROM chat_messages WHERE id = ?').run(messageId);
    return result.changes > 0;
  }

  /**
   * Remove the last user+assistant exchange from a session (for retry).
   * Deletes from the end backwards through the last assistant message
   * and its preceding user message.
   */
  deleteLastExchange(sessionId: string): void {
    runInTransaction(this.db, () => {
      const rows = this.db.prepare(
        'SELECT id, role FROM chat_messages WHERE session_id = ? ORDER BY created_at DESC LIMIT 10'
      ).all(sessionId) as Array<Record<string, unknown>>;
      let foundAssistant = false;
      for (const row of rows) {
        const role = row['role'] as string;
        const id = row['id'] as string;
        this.db.prepare('DELETE FROM chat_messages WHERE id = ?').run(id);
        if (role === 'assistant') foundAssistant = true;
        if (role === 'user' && foundAssistant) break;
      }
    });
  }

  private _mapSession(r: Record<string, unknown>) {
    let metadata: Record<string, unknown> | null = null;
    if (typeof r['metadata'] === 'string' && r['metadata']) {
      try {
        metadata = JSON.parse(r['metadata'] as string) as Record<string, unknown>;
      } catch {
        metadata = null;
      }
    } else if (r['metadata'] && typeof r['metadata'] === 'object') {
      metadata = r['metadata'] as Record<string, unknown>;
    }
    return {
      id: r['id'],
      agentId: r['agent_id'],
      userId: r['user_id'],
      title: r['title'],
      isMain: !!(r['is_main']),
      metadata,
      createdAt: toDate(r['created_at'] as string)!,
      lastMessageAt: toDate(r['last_message_at'] as string)!,
    };
  }

  /**
   * Clear stuck `isStreaming` flags left by crash/restart or the SSE error
   * race (soft-disconnect rewrite after a failed turn). Safe at process start
   * because ActiveStreamRegistry does not survive restart.
   */
  clearOrphanStreamingFlags(): number {
    const rows = this.db
      .prepare(
        `SELECT id, metadata FROM chat_messages
         WHERE role = 'assistant'
           AND metadata IS NOT NULL
           AND json_extract(metadata, '$.isStreaming') = 1`,
      )
      .all() as Array<{ id: string; metadata: string }>;

    if (rows.length === 0) return 0;

    const update = this.db.prepare('UPDATE chat_messages SET metadata = ? WHERE id = ?');
    let cleared = 0;
    for (const row of rows) {
      try {
        const meta = JSON.parse(row.metadata) as Record<string, unknown>;
        if (meta.isStreaming !== true) continue;
        meta.isStreaming = false;
        // Preserve real errors; otherwise mark stopped so UI leaves「思考中」.
        if (meta.isError !== true) meta.isStopped = true;
        update.run(JSON.stringify(meta), row.id);
        cleared++;
      } catch {
        /* skip malformed metadata */
      }
    }
    if (cleared > 0) {
      log.info(`Cleared isStreaming on ${cleared} orphan assistant message(s)`);
    }
    return cleared;
  }

  /**
   * Migrate legacy assistant messages that lack segments metadata.
   * Parses raw text content to extract tool calls and clean text into proper segments.
   * Should be called once at startup.
   */
  migrateLegacyMessages(): number {
    return runInTransaction(this.db, () => {
      const rows = this.db.prepare(
        `SELECT id, content, metadata, created_at FROM chat_messages
         WHERE role = 'assistant'
           AND (metadata IS NULL OR metadata = 'null' OR json_extract(metadata, '$.segments') IS NULL)
           AND content IS NOT NULL AND content != ''
           -- 外置指针的行走 JS 还原层，不在这里拿 content 重建。
           -- 必须显式挡 NULL：instr(NULL, x) 结果是 NULL，而 NULL = 0 也是 NULL
           -- 而非 true —— 只写 AND instr(metadata, '"$blob"') = 0 会把
           -- **metadata 为 NULL 的行全部排除**，而那正是最需要迁移的一批。
           AND (metadata IS NULL OR instr(metadata, '"$blob"') = 0)`
      ).all() as Array<Record<string, unknown>>;

      if (rows.length === 0) return 0;

      const update = this.db.prepare(
        'UPDATE chat_messages SET metadata = ? WHERE id = ?'
      );
      let migrated = 0;

      for (const row of rows) {
        const id = row['id'] as string;
        const content = row['content'] as string;
        const rawMeta = row['metadata'] as string | null;
        const existingMeta = rawMeta && rawMeta !== 'null' ? JSON.parse(rawMeta) : {};
        const createdAt = row['created_at'] as string | null;

        const segments = this._parseContentToSegments(content, createdAt ?? undefined);
        if (segments.length === 0) continue;

        existingMeta.segments = segments;
        update.run(projectJson(JSON.stringify(existingMeta)), id);
        migrated++;
      }

      if (migrated > 0) {
        log.info(`Migrated ${migrated} legacy chat messages to segment format`);
      }
      return migrated;
    });
  }

  /**
   * Migrate sessions with user_id = NULL to the given default userId.
   * Called once at startup to fix legacy data from before per-user session isolation.
   */
  migrateNullUserSessions(defaultUserId: string): number {
    const result = this.db.prepare(
      'UPDATE chat_sessions SET user_id = ? WHERE user_id IS NULL'
    ).run(defaultUserId);
    const count = Number(result.changes);
    if (count > 0) {
      log.info(`Migrated ${count} chat sessions with NULL user_id to user ${defaultUserId}`);
    }
    return count;
  }

  /**
   * Migrate sessions with user_id = 'default' to the real owner userId.
   * Called once at startup for legacy data from before auto-generated user IDs.
   */
  migrateDefaultUserSessions(realOwnerId: string): number {
    if (realOwnerId === 'default') return 0;
    const result = this.db.prepare(
      "UPDATE chat_sessions SET user_id = ? WHERE user_id = 'default'"
    ).run(realOwnerId);
    const count = Number(result.changes);
    if (count > 0) {
      log.info(`Migrated ${count} chat sessions from user_id='default' to ${realOwnerId}`);
    }
    return count;
  }

  private _parseContentToSegments(content: string, msgCreatedAt?: string): Array<Record<string, unknown>> {
    const segments: Array<Record<string, unknown>> = [];
    let remaining = content;

    remaining = remaining.replace(/<think>[\s\S]*?<\/think>/g, '');

    const toolPattern = /<(?:invoke|function_calls|antml:\w+)\b[\s\S]*?(?:<\/(?:invoke|function_calls|antml:\w+)>|$)/g;
    const parts = remaining.split(toolPattern);
    const tools = remaining.match(toolPattern) ?? [];

    const baseMs = msgCreatedAt ? new Date(msgCreatedAt).getTime() : Date.now();
    let cursorMs = baseMs;

    for (let i = 0; i < parts.length; i++) {
      const text = parts[i]!.replace(/<\/?(invoke|function_calls|antml:\w+)[^>]*>/g, '').trim();
      if (text) {
        segments.push({ type: 'text', content: text, createdAt: new Date(cursorMs).toISOString() });
        cursorMs += 1000;
      }
      if (i < tools.length) {
        const toolXml = tools[i]!;
        const nameMatch = toolXml.match(/name="([^"]+)"/);
        const toolName = nameMatch?.[1] ?? 'unknown_tool';
        segments.push({ type: 'tool', tool: toolName, status: 'done', createdAt: new Date(cursorMs).toISOString() });
        cursorMs += 2000;
      }
    }

    return segments;
  }

  searchMessages(query: string, limit = 30, agentId?: string) {
    const pattern = `%${query}%`;
    // `session_title` rides along so search results can show WHICH conversation a
    // hit belongs to (the result row is otherwise indistinguishable across tabs).
    // agentId 过滤 = 只搜与该 agent 的会话（「Messages with <agent>」口径）。
    const agentClause = agentId ? ' AND cs.agent_id = ?' : '';
    const rows = this.db.prepare(
      `SELECT cm.*, cs.agent_id as session_agent_id, cs.title as session_title
       FROM chat_messages cm
       JOIN chat_sessions cs ON cm.session_id = cs.id
       WHERE cm.content LIKE ?${agentClause}
       ORDER BY cm.created_at DESC LIMIT ?`
    ).all(...(agentId ? [pattern, agentId, limit] : [pattern, limit])) as Record<string, unknown>[];
    return rows.map(r => ({
      ...this._mapMsg(r),
      sessionAgentId: r['session_agent_id'] as string,
      sessionTitle: (r['session_title'] as string | null) ?? null,
    }));
  }

  private _mapMsg(r: Record<string, unknown>) {
    return {
      id: r['id'],
      sessionId: r['session_id'],
      agentId: r['agent_id'],
      role: r['role'],
      content: r['content'],
      // imageRefs → images(URL)：前端始终看到 `images: string[]`，无需知道背后是文件。
      metadata: expandImageRefs(fromJson(r['metadata'] as string) as Record<string, unknown> | null),
      tokensUsed: r['tokens_used'],
      createdAt: toDate(r['created_at'] as string)!,
    };
  }
}

export class SqliteChannelMessageRepo {
  constructor(private db: DatabaseSync) {}

  async append(data: {
    orgId: string;
    channel: string;
    senderId: string;
    senderType: string;
    senderName: string;
    text: string;
    mentions?: string[];
    metadata?: Record<string, unknown>;
    replyToId?: string;
  }) {
    const id = generateId('chm');
    const ts = now();
    this.db
      .prepare(
        'INSERT INTO channel_messages (id, org_id, channel, sender_id, sender_type, sender_name, text, mentions, metadata, reply_to_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        id,
        data.orgId,
        data.channel,
        data.senderId,
        data.senderType,
        data.senderName,
        data.text,
        toJson(data.mentions ?? []),
        toJson(data.metadata ?? {}),
        data.replyToId ?? null,
        ts
      );
    return {
      id,
      orgId: data.orgId,
      channel: data.channel,
      senderId: data.senderId,
      senderType: data.senderType,
      senderName: data.senderName,
      text: data.text,
      mentions: data.mentions ?? [],
      // 与 getMessages 同形：写入返回行也要经过 expandImageRefs（唯一展开点）。
      // 否则发送后前端用返回行替换乐观气泡时 metadata.images 为空 —— 图片
      // 从气泡里消失，刷新后 GET 才回来（Owner 2027-01-01 报的「给自己记笔记发图」）。
      metadata: data.metadata ? expandImageRefs(data.metadata) : null,
      replyToId: data.replyToId,
      createdAt: new Date(ts),
    };
  }

  getMessages(channel: string, limit = 50, before?: string) {
    let q = `SELECT m.*, r.sender_name AS reply_to_sender, SUBSTR(r.text, 1, 120) AS reply_to_text
      FROM channel_messages m LEFT JOIN channel_messages r ON m.reply_to_id = r.id
      WHERE m.channel = ?`;
    const vals: SqlParams = [channel];
    if (before) {
      q += ' AND m.created_at < ?';
      vals.push(before);
    }
    q += ' ORDER BY m.created_at DESC LIMIT ?';
    vals.push(limit + 1);
    const rows = (this.db.prepare(q).all(...vals) as Record<string, unknown>[]).map(r => ({
      id: r['id'],
      orgId: r['org_id'],
      channel: r['channel'],
      senderId: r['sender_id'],
      senderType: r['sender_type'],
      senderName: r['sender_name'],
      text: r['text'],
      mentions: arrayFromJson(r['mentions'] as string),
      metadata: expandImageRefs(fromJson<Record<string, unknown>>(r['metadata'] as string)),
      replyToId: (r['reply_to_id'] as string) ?? undefined,
      replyToSender: (r['reply_to_sender'] as string) ?? undefined,
      replyToText: (r['reply_to_text'] as string) ?? undefined,
      createdAt: toDate(r['created_at'] as string)!,
    }));
    const hasMore = rows.length > limit;
    return { messages: rows.slice(0, limit).reverse(), hasMore };
  }

  getMessageById(id: string) {
    const r = this.db.prepare('SELECT * FROM channel_messages WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      id: r['id'] as string,
      senderName: r['sender_name'] as string,
      senderType: r['sender_type'] as string,
      senderId: r['sender_id'] as string,
      text: r['text'] as string,
    };
  }

  searchMessages(query: string, channel?: string, limit = 30) {
    const pattern = `%${query}%`;
    let q = 'SELECT * FROM channel_messages WHERE text LIKE ?';
    const vals: SqlParams = [pattern];
    if (channel) {
      q += ' AND channel = ?';
      vals.push(channel);
    }
    q += ' ORDER BY created_at DESC LIMIT ?';
    vals.push(limit);
    const rows = (this.db.prepare(q).all(...vals) as Record<string, unknown>[]).map(r => ({
      id: r['id'] as string,
      channel: r['channel'] as string,
      senderId: r['sender_id'] as string,
      senderType: r['sender_type'] as string,
      senderName: r['sender_name'] as string,
      text: r['text'] as string,
      createdAt: toDate(r['created_at'] as string)!,
    }));
    return rows;
  }
}

export class SqliteUserRepo {
  constructor(private db: DatabaseSync) {}

  /**
   * A4 人类邮箱隔离：`users.email` 只放人类邮箱，不得占用组织邮箱格式
   * `<local>.<org>@markus.global`（平台保留地址、外部域地址不受限）。
   *
   * 唯一执行点：所有写 email 的路径（create / upsert / updateProfile）都经过这里。
   * 拒绝而不是自动改写 —— 自动 slugify/小写化会让「写进去的」与「查得到的」
   * 变成两个事实，并且让人永远不知道自己写错了。
   */
  private assertHumanEmail(email: string | undefined): void {
    if (!email || !isMarkusOrgAddress(email)) return;
    throw new Error(
      `users.email cannot be an organisation address (${email}). ` +
        `Organisation mailboxes are <local>.<org>@markus.global and are claimed via bind_address; ` +
        `use the person's own mailbox instead.`,
    );
  }

  create(data: {
    id: string;
    orgId: string;
    name: string;
    email?: string;
    role?: string;
    teamId?: string;
    passwordHash?: string;
    hubUserId?: string;
    avatarUrl?: string;
  }) {
    this.assertHumanEmail(data.email);
    this.db
      .prepare(
        'INSERT INTO users (id, org_id, name, email, role, team_id, password_hash, hub_user_id, avatar_url, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        data.id,
        data.orgId,
        data.name,
        data.email ?? null,
        data.role ?? 'member',
        data.teamId ?? null,
        data.passwordHash ?? null,
        data.hubUserId ?? null,
        data.avatarUrl ?? null,
        now()
      );
    return this.findById(data.id)!;
  }

  async upsert(data: {
    id: string;
    orgId: string;
    name: string;
    email?: string;
    role?: string;
    teamId?: string;
    passwordHash?: string;
    hubUserId?: string;
  }) {
    this.assertHumanEmail(data.email);
    this.db
      .prepare(
        `INSERT INTO users (id, org_id, name, email, role, team_id, password_hash, hub_user_id, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, email = excluded.email, role = excluded.role, team_id = excluded.team_id, password_hash = COALESCE(excluded.password_hash, password_hash), hub_user_id = COALESCE(excluded.hub_user_id, hub_user_id)`
      )
      .run(
        data.id,
        data.orgId,
        data.name,
        data.email ?? null,
        data.role ?? 'member',
        data.teamId ?? null,
        data.passwordHash ?? null,
        data.hubUserId ?? null,
        now()
      );
  }

  async updateTeamId(id: string, teamId: string | null) {
    this.db.prepare('UPDATE users SET team_id = ? WHERE id = ?').run(teamId, id);
  }

  async clearTeamReferences(teamId: string) {
    this.db.prepare('UPDATE users SET team_id = NULL WHERE team_id = ?').run(teamId);
  }

  async delete(id: string) {
    this.db.prepare("UPDATE users SET deleted_at = datetime('now') WHERE id = ?").run(id);
  }

  findByEmail(email: string) {
    const r = this.db.prepare('SELECT * FROM users WHERE email = ? AND deleted_at IS NULL').get(email) as
      | Record<string, unknown>
      | undefined;
    return r ? this._map(r) : null;
  }

  findByHubUserId(hubUserId: string) {
    const r = this.db.prepare('SELECT * FROM users WHERE hub_user_id = ? AND deleted_at IS NULL').get(hubUserId) as
      | Record<string, unknown>
      | undefined;
    return r ? this._map(r) : null;
  }

  updateHubUserId(id: string, hubUserId: string, hubUsername?: string) {
    if (hubUsername) {
      this.db.prepare('UPDATE users SET hub_user_id = ?, hub_username = ? WHERE id = ?').run(hubUserId, hubUsername, id);
    } else {
      this.db.prepare('UPDATE users SET hub_user_id = ? WHERE id = ?').run(hubUserId, id);
    }
  }

  /** Read the Hub token bound to a specific user (per-user credential storage). */
  getHubToken(id: string): string | null {
    const r = this.db.prepare('SELECT hub_token FROM users WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? (r['hub_token'] as string | null) ?? null : null;
  }

  /** Persist (or clear) the Hub token bound to a specific user. */
  setHubToken(id: string, token: string | null) {
    this.db.prepare('UPDATE users SET hub_token = ? WHERE id = ?').run(token, id);
  }

  findById(id: string) {
    const r = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? this._map(r) : null;
  }

  listByOrg(orgId: string) {
    return (
      this.db.prepare('SELECT * FROM users WHERE org_id = ? AND deleted_at IS NULL').all(orgId) as Record<
        string,
        unknown
      >[]
    ).map(r => this._map(r));
  }

  updateLastLogin(id: string) {
    this.db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(now(), id);
  }

  updatePassword(id: string, passwordHash: string) {
    this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, id);
  }

  updateProfile(id: string, data: { name?: string; email?: string; role?: string; avatarUrl?: string | null }) {
    this.assertHumanEmail(data.email);
    const sets: string[] = [];
    const vals: SqlParams = [];
    if (data.name !== undefined) {
      sets.push('name = ?');
      vals.push(data.name);
    }
    if (data.email !== undefined) {
      sets.push('email = ?');
      vals.push(data.email);
    }
    if (data.role !== undefined) {
      sets.push('role = ?');
      vals.push(data.role);
    }
    if (data.avatarUrl !== undefined) {
      sets.push('avatar_url = ?');
      vals.push(data.avatarUrl);
    }
    if (sets.length === 0) return null;
    vals.push(id);
    this.db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return this.findById(id);
  }

  countByOrg(orgId: string): number {
    const r = this.db.prepare('SELECT COUNT(*) as cnt FROM users WHERE org_id = ? AND deleted_at IS NULL').get(orgId) as {
      cnt: number;
    };
    return r.cnt;
  }

  updateAvatarUrl(id: string, avatarUrl: string | null) {
    this.db.prepare('UPDATE users SET avatar_url = ? WHERE id = ?').run(avatarUrl, id);
  }

  updatePreferences(id: string, preferences: Record<string, unknown>) {
    this.db.prepare('UPDATE users SET preferences = ? WHERE id = ?').run(JSON.stringify(preferences), id);
    return this.findById(id);
  }

  setInviteToken(id: string, token: string, expiresAt: string) {
    this.db.prepare('UPDATE users SET invite_token = ?, invite_expires_at = ? WHERE id = ?').run(token, expiresAt, id);
  }

  findByInviteToken(token: string) {
    const r = this.db.prepare('SELECT * FROM users WHERE invite_token = ? AND deleted_at IS NULL').get(token) as
      | Record<string, unknown>
      | undefined;
    return r ? this._map(r) : null;
  }

  clearInviteToken(id: string) {
    this.db.prepare('UPDATE users SET invite_token = NULL, invite_expires_at = NULL WHERE id = ?').run(id);
  }

  findDeletedByEmail(email: string) {
    const r = this.db.prepare('SELECT * FROM users WHERE email = ? AND deleted_at IS NOT NULL').get(email) as
      | Record<string, unknown>
      | undefined;
    return r ? this._map(r) : null;
  }

  reactivate(id: string, data: { name: string; role: string }) {
    this.db.prepare('UPDATE users SET deleted_at = NULL, name = ?, role = ?, invite_token = NULL, invite_expires_at = NULL WHERE id = ?')
      .run(data.name, data.role, id);
  }

  /**
   * Migrate the legacy 'default' user row to a real auto-generated ID.
   * Returns the new ID if migration happened, or null if no legacy row existed.
   */
  migrateDefaultId(newId: string): string | null {
    const existing = this.findById('default');
    if (!existing) return null;

    // Check if a row with the newId already exists (from a prior ensureAdminUser)
    const alreadyMigrated = this.findById(newId);
    if (alreadyMigrated) {
      // Just delete the legacy 'default' row
      this.db.prepare("DELETE FROM users WHERE id = 'default'").run();
      return newId;
    }

    // Rename the row
    this.db.prepare("UPDATE users SET id = ? WHERE id = 'default'").run(newId);
    log.info(`Migrated user id='default' to '${newId}'`);
    return newId;
  }

  private _map(r: Record<string, unknown>) {
    return {
      id: r['id'],
      orgId: r['org_id'],
      name: r['name'],
      email: r['email'],
      role: r['role'],
      teamId: r['team_id'],
      passwordHash: r['password_hash'],
      avatarUrl: r['avatar_url'] as string | null,
      hubUserId: r['hub_user_id'] as string | null,
      hubUsername: r['hub_username'] as string | null,
      inviteToken: r['invite_token'] as string | null,
      inviteExpiresAt: r['invite_expires_at'] as string | null,
      preferences: fromJson<Record<string, unknown>>(r['preferences'] as string) ?? undefined,
      createdAt: toDate(r['created_at'] as string),
      lastLoginAt: toDate(r['last_login_at'] as string),
    };
  }
}

export class SqliteTeamRepo {
  constructor(private db: DatabaseSync) {}

  create(data: {
    id: string;
    orgId: string;
    name: string;
    description?: string;
    managerId?: string;
    managerType?: string;
  }) {
    this.db
      .prepare(
        'INSERT INTO teams (id, org_id, name, description, manager_id, manager_type, created_at) VALUES (?,?,?,?,?,?,?)'
      )
      .run(
        data.id,
        data.orgId,
        data.name,
        data.description ?? null,
        data.managerId ?? null,
        data.managerType ?? null,
        now()
      );
    return this.findById(data.id)!;
  }

  findById(id: string) {
    const r = this.db.prepare('SELECT * FROM teams WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? this._map(r) : undefined;
  }

  findByOrgId(orgId: string) {
    return (
      this.db.prepare('SELECT * FROM teams WHERE org_id = ?').all(orgId) as Record<
        string,
        unknown
      >[]
    ).map(r => this._map(r));
  }

  update(
    id: string,
    data: {
      name?: string;
      description?: string;
      managerId?: string | null;
      managerType?: string | null;
    }
  ) {
    const sets: string[] = [];
    const vals: SqlParams = [];
    if (data.name !== undefined) {
      sets.push('name = ?');
      vals.push(data.name);
    }
    if (data.description !== undefined) {
      sets.push('description = ?');
      vals.push(data.description);
    }
    if (data.managerId !== undefined) {
      sets.push('manager_id = ?');
      vals.push(data.managerId);
    }
    if (data.managerType !== undefined) {
      sets.push('manager_type = ?');
      vals.push(data.managerType);
    }
    if (sets.length === 0) return;
    vals.push(id);
    this.db.prepare(`UPDATE teams SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  delete(id: string) {
    this.db.prepare('DELETE FROM teams WHERE id = ?').run(id);
  }

  updateAvatarUrl(id: string, avatarUrl: string | null) {
    this.db.prepare('UPDATE teams SET avatar_url = ? WHERE id = ?').run(avatarUrl, id);
  }

  private _map(r: Record<string, unknown>) {
    return {
      id: r['id'],
      orgId: r['org_id'],
      name: r['name'],
      description: r['description'],
      managerId: r['manager_id'],
      managerType: r['manager_type'],
      avatarUrl: r['avatar_url'] as string | null,
      createdAt: toDate(r['created_at'] as string),
    };
  }
}

// ─── External Agent Registration ──────────────────────────────────────────────

export interface SqliteExternalAgentRegistration {
  externalAgentId: string;
  agentName: string;
  orgId: string;
  capabilities: string[];
  platform?: string;
  platformConfig?: string;
  agentCardUrl?: string;
  /** @deprecated Use platformConfig */
  openClawConfig?: string;
  registeredAt: string;
  markusAgentId?: string;
  lastHeartbeat?: string;
  connected: boolean;
}

export class SqliteExternalAgentRepo {
  constructor(private db: DatabaseSync) {}

  async save(reg: SqliteExternalAgentRegistration): Promise<void> {
    this.db.prepare(`
      INSERT OR REPLACE INTO external_agent_registrations
        (external_agent_id, org_id, agent_name, markus_agent_id, capabilities,
         platform, platform_config, agent_card_url, openclaw_config,
         connected, last_heartbeat, registered_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      reg.externalAgentId,
      reg.orgId,
      reg.agentName,
      reg.markusAgentId ?? null,
      toJson(reg.capabilities),
      reg.platform ?? null,
      reg.platformConfig ?? null,
      reg.agentCardUrl ?? null,
      reg.openClawConfig ?? null,
      reg.connected ? 1 : 0,
      reg.lastHeartbeat ?? null,
      reg.registeredAt,
      now(),
    );
  }

  async delete(externalAgentId: string, orgId: string): Promise<boolean> {
    const result = this.db.prepare(
      'DELETE FROM external_agent_registrations WHERE external_agent_id = ? AND org_id = ?'
    ).run(externalAgentId, orgId);
    return result.changes > 0;
  }

  async update(externalAgentId: string, orgId: string, patch: { connected?: boolean; lastHeartbeat?: string }): Promise<void> {
    const sets: string[] = ['updated_at = ?'];
    const vals: SqlParams = [now()];
    if (patch.connected !== undefined) { sets.push('connected = ?'); vals.push(patch.connected ? 1 : 0); }
    if (patch.lastHeartbeat !== undefined) { sets.push('last_heartbeat = ?'); vals.push(patch.lastHeartbeat); }
    vals.push(externalAgentId, orgId);
    this.db.prepare(`UPDATE external_agent_registrations SET ${sets.join(', ')} WHERE external_agent_id = ? AND org_id = ?`).run(...vals);
  }

  async loadAll(): Promise<SqliteExternalAgentRegistration[]> {
    const rows = this.db.prepare('SELECT * FROM external_agent_registrations').all() as Record<string, unknown>[];
    return rows.map(r => ({
      externalAgentId: r['external_agent_id'] as string,
      agentName: r['agent_name'] as string,
      orgId: r['org_id'] as string,
      capabilities: arrayFromJson(r['capabilities'] as string),
      platform: r['platform'] as string | undefined,
      platformConfig: r['platform_config'] as string | undefined,
      agentCardUrl: r['agent_card_url'] as string | undefined,
      openClawConfig: r['openclaw_config'] as string | undefined,
      registeredAt: r['registered_at'] as string,
      markusAgentId: r['markus_agent_id'] as string | undefined,
      lastHeartbeat: r['last_heartbeat'] as string | undefined,
      connected: !!(r['connected'] as number),
    }));
  }
}

// ─── Deliverables ──────────────────────────────────────────────────────────────

export class SqliteDeliverableRepo {
  constructor(private db: DatabaseSync) {}

  async create(data: {
    id: string; type: string; title: string; summary: string; reference?: string;
    format?: string;
    tags?: string[]; status?: string; taskId?: string; agentId?: string;
    projectId?: string; requirementId?: string;
    diffStats?: Record<string, number>; testResults?: Record<string, number>;
    artifactType?: string; artifactData?: Record<string, unknown>;
    source?: string; knowledgeRoot?: string; content?: string;
    hubShareId?: string | null; shareStatus?: string | null;
    shareUrl?: string | null; shareVisibility?: string | null;
    shareReason?: string | null;
  }) {
    const n = now();
    this.db.prepare(`
      INSERT INTO deliverables (id, type, title, summary, reference, format, tags, status,
        source, knowledge_root, content,
        task_id, agent_id, project_id, requirement_id, diff_stats, test_results,
        artifact_type, artifact_data, access_count, hub_share_id, share_status, share_url,
        share_visibility, share_reason, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      data.id, data.type, data.title ?? '', data.summary ?? '', data.reference ?? '',
      data.format ?? null,
      arrayToJson(data.tags), data.status ?? 'active',
      data.source ?? 'agent', data.knowledgeRoot ?? null, data.content ?? null,
      data.taskId ?? null, data.agentId ?? null, data.projectId ?? null,
      data.requirementId ?? null,
      data.diffStats ? toJson(data.diffStats) : null,
      data.testResults ? toJson(data.testResults) : null,
      data.artifactType ?? null,
      data.artifactData ? toJson(data.artifactData) : null,
      data.hubShareId ?? null,
      data.shareStatus ?? null,
      data.shareUrl ?? null,
      data.shareVisibility ?? null,
      data.shareReason ?? null,
      n, n,
    );
    return this.findById(data.id);
  }

  async findById(id: string) {
    const r = this.db.prepare('SELECT * FROM deliverables WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.mapRow(r) : null;
  }

  async search(opts: { query?: string; projectId?: string; agentId?: string; taskId?: string; type?: string; status?: string; source?: string; limit?: number }) {
    const where: string[] = [];
    const params: SqlParams = [];
    if (opts.query) { where.push("(title LIKE ? OR summary LIKE ? OR tags LIKE ? OR content LIKE ?)"); const q = `%${opts.query}%`; params.push(q, q, q, q); }
    if (opts.projectId) { where.push('project_id = ?'); params.push(opts.projectId); }
    if (opts.agentId) { where.push('agent_id = ?'); params.push(opts.agentId); }
    if (opts.taskId) { where.push('task_id = ?'); params.push(opts.taskId); }
    if (opts.type) { where.push('type = ?'); params.push(opts.type); }
    if (opts.status) { where.push('status = ?'); params.push(opts.status); }
    if (opts.source) { where.push('source = ?'); params.push(opts.source); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const limit = opts.limit ?? 100;
    const rows = this.db.prepare(`SELECT * FROM deliverables ${clause} ORDER BY updated_at DESC LIMIT ?`).all(...params, limit) as Record<string, unknown>[];
    return rows.map(r => this.mapRow(r));
  }

  async update(id: string, patch: Record<string, unknown>) {
    const updatedAt = (patch.updatedAt as string | undefined) ?? now();
    const sets: string[] = ['updated_at = ?'];
    const vals: SqlParams = [updatedAt];
    if (patch.title !== undefined) { sets.push('title = ?'); vals.push(patch.title as SQLInputValue); }
    if (patch.summary !== undefined) { sets.push('summary = ?'); vals.push(patch.summary as SQLInputValue); }
    if (patch.status !== undefined) { sets.push('status = ?'); vals.push(patch.status as SQLInputValue); }
    if (patch.tags !== undefined) { sets.push('tags = ?'); vals.push(arrayToJson(patch.tags)); }
    if (patch.reference !== undefined) { sets.push('reference = ?'); vals.push(patch.reference as SQLInputValue); }
    if (patch.format !== undefined) { sets.push('format = ?'); vals.push(patch.format as SQLInputValue); }
    if (patch.source !== undefined) { sets.push('source = ?'); vals.push(patch.source as SQLInputValue); }
    if (patch.knowledgeRoot !== undefined) { sets.push('knowledge_root = ?'); vals.push(patch.knowledgeRoot as SQLInputValue); }
    if (patch.content !== undefined) { sets.push('content = ?'); vals.push(patch.content as SQLInputValue); }
    if (patch.type !== undefined) { sets.push('type = ?'); vals.push(patch.type as SQLInputValue); }
    if (patch.taskId !== undefined) { sets.push('task_id = ?'); vals.push(patch.taskId as SQLInputValue); }
    if (patch.agentId !== undefined) { sets.push('agent_id = ?'); vals.push(patch.agentId as SQLInputValue); }
    if (patch.projectId !== undefined) { sets.push('project_id = ?'); vals.push(patch.projectId as SQLInputValue); }
    if (patch.artifactType !== undefined) { sets.push('artifact_type = ?'); vals.push(patch.artifactType as SQLInputValue); }
    if (patch.artifactData !== undefined) { sets.push('artifact_data = ?'); vals.push(toJson(patch.artifactData)); }
    if (patch.diffStats !== undefined) { sets.push('diff_stats = ?'); vals.push(toJson(patch.diffStats)); }
    if (patch.testResults !== undefined) { sets.push('test_results = ?'); vals.push(toJson(patch.testResults)); }
    if (patch.hubShareId !== undefined) { sets.push('hub_share_id = ?'); vals.push(patch.hubShareId as SQLInputValue); }
    if (patch.shareStatus !== undefined) { sets.push('share_status = ?'); vals.push(patch.shareStatus as SQLInputValue); }
    if (patch.shareUrl !== undefined) { sets.push('share_url = ?'); vals.push(patch.shareUrl as SQLInputValue); }
    if (patch.shareVisibility !== undefined) { sets.push('share_visibility = ?'); vals.push(patch.shareVisibility as SQLInputValue); }
    if (patch.shareReason !== undefined) { sets.push('share_reason = ?'); vals.push(patch.shareReason as SQLInputValue); }
    vals.push(id);
    this.db.prepare(`UPDATE deliverables SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return this.findById(id);
  }

  async recordAccess(id: string) {
    this.db.prepare('UPDATE deliverables SET access_count = access_count + 1 WHERE id = ?').run(id);
  }

  async remove(id: string) {
    this.db.prepare("UPDATE deliverables SET status = 'outdated', updated_at = ? WHERE id = ?").run(now(), id);
  }

  async delete(id: string) {
    this.db.prepare('DELETE FROM deliverables WHERE id = ?').run(id);
  }

  /**
   * Load deliverables for the in-memory cache that backs search.
   *
   * `limit` used to default to 500 and the service passed 5000, so the cache —
   * and therefore `search()`'s `total` — could never exceed 5000 while the table
   * held 8 216 non-outdated rows. The UI showed "产出(5000)" as if that were the
   * complete archive; 3 216 deliverables were unreachable, and nothing surfaced
   * the truncation.
   *
   * Omitting `limit` now returns everything. That is affordable here: the whole
   * non-outdated set is ~3.4 MB of content, and the cache is the thing search
   * scores against. Callers that genuinely want a page still pass a limit.
   */
  async listAll(limit?: number) {
    const base = "SELECT * FROM deliverables WHERE status != 'outdated' ORDER BY updated_at DESC";
    const rows = (limit === undefined
      ? this.db.prepare(base).all()
      : this.db.prepare(`${base} LIMIT ?`).all(limit)) as Record<string, unknown>[];
    return rows.map(r => this.mapRow(r));
  }

  async listTaskIdsWithDeliverables(): Promise<Set<string>> {
    const rows = this.db.prepare('SELECT DISTINCT task_id FROM deliverables WHERE task_id IS NOT NULL').all() as Array<{ task_id: string }>;
    return new Set(rows.map(r => r.task_id));
  }

  async deleteByTask(taskId: string) {
    this.db.prepare('DELETE FROM deliverables WHERE task_id = ?').run(taskId);
  }

  private mapRow(r: Record<string, unknown>) {
    return {
      id: r['id'] as string,
      type: r['type'] as string,
      title: r['title'] as string,
      summary: r['summary'] as string,
      reference: r['reference'] as string,
      format: (r['format'] as string) ?? null,
      tags: arrayFromJson(r['tags'] as string) ?? [],
      status: r['status'] as string,
      source: (r['source'] as string) ?? 'agent',
      knowledgeRoot: (r['knowledge_root'] as string) ?? null,
      content: (r['content'] as string) ?? null,
      taskId: r['task_id'] as string | null,
      agentId: r['agent_id'] as string | null,
      projectId: r['project_id'] as string | null,
      requirementId: r['requirement_id'] as string | null,
      diffStats: fromJson<Record<string, number>>(r['diff_stats'] as string),
      testResults: fromJson<Record<string, number>>(r['test_results'] as string),
      artifactType: r['artifact_type'] as string | null,
      artifactData: r['artifact_data'] ? fromJson<Record<string, unknown>>(r['artifact_data'] as string) : null,
      accessCount: (r['access_count'] as number) ?? 0,
      hubShareId: (r['hub_share_id'] as string) ?? null,
      shareStatus: (r['share_status'] as string) ?? null,
      shareUrl: (r['share_url'] as string) ?? null,
      shareVisibility: (r['share_visibility'] as string) ?? null,
      shareReason: (r['share_reason'] as string) ?? null,
      createdAt: r['created_at'] ? new Date(r['created_at'] as string) : new Date(),
      updatedAt: r['updated_at'] ? new Date(r['updated_at'] as string) : new Date(),
    };
  }
}

// ─── Activity Repository ──────────────────────────────────────────────────────

export interface ActivityRecord {
  id: string;
  agentId: string;
  mailboxItemId?: string;
  type: string;
  label: string;
  taskId?: string | null;
  startedAt: string;
  endedAt?: string | null;
  /** C9-B：产生这一行的那轮工作（可空 —— 早于身份链的历史行合法）。 */
  workUnitRef?: string | null;
  totalTokens: number;
  totalTools: number;
  /**
   * 该回合逐次 LLM 调用的用量汇总（owner 12-27「统计信息不全」）：
   * `llmOutputTokens` = Σ output（与聊天页脚同源）；`llmTokensPerSec` = 生成速度
   * （generation 优先，回退 request 墙钟）；`llmTokensPerSecBasis` 说明计时来源。
   * **与 totalTokens（prompt 侧重放账）不是同一个数** —— 两个口径各自诚实。
   */
  llmOutputTokens?: number;
  llmTokensPerSec?: number | null;
  llmTokensPerSecBasis?: 'generation' | 'request' | null;
  success: boolean;
  summary: string;
  keywords: string;
  createdAt: string;
}

export interface ActivityLogRecord {
  id: number;
  activityId: string;
  seq: number;
  type: string;
  content: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

// C10-0E（G8）：activity 的「当前态」是派生值，定义只此一份，所有读方法包一层。
// 基础行只写一次（insertActivity）；结束/更正 = agent_activity_logs 里新的
// activity_end 事件（payload 在 metadata）。旧行（C10-0E 之前）结束数据在行上、
// 没有 end 事件 ⇒ COALESCE 落回原值，派生是恒等映射，无需迁移。
// 多个 end 事件取最新（seq DESC, id DESC）—— 与旧 UPDATE 的 last-wins 语义一致。
// ─── 「活动当前态」的唯一派生定义（T2）────────────────────────────────────
//
// 这三段是**同一个事实的三块拼图**，必须一起改、一起读：
//   · ACTIVITY_DERIVED_COLS —— 当前态列 = 最新 activity_end 事件优先，落回原列（C10-0E 之前的老行）
//   · ACTIVITY_DERIVED_FROM —— 取「每个 activity 的最新一条 activity_end」（seq DESC, id DESC）
//   · ACTIVITY_CURRENT_SELECT —— 上面两者 + 基础列；所有读路径都从它派生
//
// 为什么必须抽出来（2026-12-10 T2 实测的台账事故）：
//   `agent_activities.total_tokens` 原列自 C10-0E 起**没有任何写者**
//   （全仓 `UPDATE agent_activities SET …` = 0 处，写者只有 appendActivityEnd）。
//   任何「SUM(total_tokens) FROM agent_activities」都会诚实地读出 0，
//   于是 2026-12-10 的读数把「1,205,375,203 tokens」记成了「全 0」——不是账本坏了，
//   是读数绕过了派生视图。把列表达式收敛在这一个常量里，聚合查询就只能复用它，
//   不可能再出现「第二个口径」。回归测试：sqlite-activity-totals.test.ts。
//
// 【`a.total_tokens` 这个 fallback 的适用前提（写死在这，别当成兜底随意用）】
//   COALESCE 的第二项只对「**没有 activity_end 事件的旧行**」（C10-0E 之前的纪元）
//   成立：那些行的结束数据在行上、没有 end 事件，派生必须是恒等映射，否则老数据会
//   静默变成 0（且无法迁移——agent_activities 是 append-only）。
//   ⇒ 一旦某行**有** end 事件，真值只能是事件里的值；原列的值永远不参与。
//   ⇒ 任何聚合都不得绕过本常量直接 SUM 原列（那会得到 0，而不是"老数据"）。
const ACTIVITY_DERIVED_COLS = `COALESCE(json_extract(e.metadata, '$.endedAt'), a.ended_at) AS ended_at,
       COALESCE(json_extract(e.metadata, '$.totalTokens'), a.total_tokens) AS total_tokens,
       COALESCE(json_extract(e.metadata, '$.totalTools'), a.total_tools) AS total_tools,
       COALESCE(json_extract(e.metadata, '$.success'), a.success) AS success,
       COALESCE(json_extract(e.metadata, '$.summary'), a.summary) AS summary,
       COALESCE(json_extract(e.metadata, '$.keywords'), a.keywords) AS keywords`;

const ACTIVITY_DERIVED_FROM = `FROM agent_activities a
LEFT JOIN (
  SELECT activity_id, metadata,
         ROW_NUMBER() OVER (PARTITION BY activity_id ORDER BY seq DESC, id DESC) AS rn
  FROM agent_activity_logs
  WHERE type = 'activity_end'
) e ON e.activity_id = a.id AND e.rn = 1`;

const ACTIVITY_CURRENT_SELECT = `SELECT a.id, a.agent_id, a.mailbox_item_id, a.type, a.label, a.task_id,
       a.started_at, a.work_unit_ref, a.created_at,
       ${ACTIVITY_DERIVED_COLS}
${ACTIVITY_DERIVED_FROM}`;

// ─── 「回合」的唯一定义（R13-T1，2026-12-12）────────────────────────────────────
//
// 一个回合 = 窗口 [since, until) 内的一行 agent_activities。定义只存在这一条 SQL：
// mailbox / decision 的 windowCounts 各挂一个 turnCount 读口，三张表的「窗口内几回合」
// 跑的是同一段文本 —— 三个读口，一个数。各表自己的行数（投递数、pick 数）留在各自
// 字段里，作为 costReport.turns.proxies 的旁证（带 delta 与成因）。
// 为什么不是 work unit：work_units 无时间列、无法开窗；为什么不是 pick：requeue/preempt
// 会产生重复 pick，且 heartbeat/loop 根本不走 pick。完整叙述：docs/architecture/mailbox-system.md §6。
const WINDOW_TURN_COUNT_SQL = `SELECT COUNT(*) AS n FROM agent_activities WHERE started_at >= ? AND started_at < ?`;

function countWindowTurns(db: DatabaseSync, since: string, until: string): number {
  const r = db.prepare(WINDOW_TURN_COUNT_SQL).get(since, until) as { n: number } | undefined;
  return Number(r?.['n'] ?? 0);
}

/**
 * 窗口内的活动用量汇总 —— **只读派生视图**，与 `queryActivities` 用同一个
 * `ACTIVITY_DERIVED_COLS`（见上方常量块的说明）。
 *
 * 为什么把它做成 repo 方法而不是让调用方自己写 SQL：`total_tokens` 原列自 C10-0E
 * 起零写者，任何绕过派生视图的聚合都会诚实地读出 0。汇总口径必须只能从这里出去。
 */
export interface ActivityWindowTotals {
  /** 窗口内 start 的活动行数（逐回合的 durable 载体） */
  activities: number;
  /** 其中已收口（有 activity_end 事件或 ended_at）的行数 */
  ended: number;
  /**
   * 窗口内**未收口**的行数 = activities − ended。
   *
   * 刻意不叫 `open` / `running`：一个没有 activity_end 的活动**不代表它还在跑**
   * —— liveness 只由 `work_units`(`status=running` + `claimed_by` + `lease_until`) 回答，
   * 这是 architecture-guard 的 `no-activity-liveness` 规则，也是本字段用补集推导、
   * 而不去直数「结束时间列为空」的原因（那种写法会把"没记结束"读成"还在跑"）。
   */
  notClosed: number;
  totalTokens: number;
  totalTools: number;
  /** totalTokens > 0 的行数 —— 用来暴露"有多少回合根本没记用量" */
  withTokens: number;
  /** 按活动类型的明细（同一派生定义，不接受第二个口径） */
  byType: Array<{ type: string; activities: number; totalTokens: number; totalTools: number; notClosed: number }>;
}

/** 窗口内 LLM 调用的用量汇总 —— 唯一有逐次明细的介质（`agent_activity_logs.metadata`）。 */
export interface LlmUsageWindow {
  calls: number;
  /** 只覆盖"有 promptTokens 明细"的那部分调用；无明细时 null（不是 0） */
  avgPromptTokens: number | null;
  avgOutputTokens: number | null;
  sumPromptTokens: number;
  sumOutputTokens: number;
  sumCacheReadTokens: number;
  avgCacheHitRate: number | null;
  failedCalls: number;
  /** 没有 promptTokens 明细的调用数：告诉读者均值的分母有多大 */
  callsWithoutPromptDetail: number;
}

/** 逐回合 token 明细行（tokenRollup.byTurn）—— 窗口内每个活动一行，含 0 调用回合。 */
export interface TurnTokenRow {
  activityId: string;
  agentId: string;
  type: string;
  label: string;
  startedAt: string;
  llmCalls: number;
  promptTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

/** token rollup 分组（按 agent / 按活动类型）—— 从同一批 byTurn 行汇总，不是第二条 SQL。 */
export interface TokenRollupGroup {
  key: string;
  /** 组内回合数（含 0 调用回合） */
  turns: number;
  /** 组内有 ≥1 次 llm_request 调用的回合数 —— 逐回合均值的分母 */
  turnsWithLlm: number;
  llmCalls: number;
  promptTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

/**
 * 按回合 / 按 agent / 按活动类型的 token rollup（R13-T1）。介质与 `llmUsage` 相同：
 * `agent_activity_logs` 的 llm_request 行。一次分组查询（GROUP BY activity）拿到
 * byTurn，byAgent / byType 由**同一批行**在 JS 里汇总 —— 三个分组，一条 SQL。
 *
 * 归属口径：回合的 token **跟着回合走** —— 日志按 activity_id 连接，不再按日志自身
 * created_at 二次过滤（否则跨窗口边缘的一个回合会被拆成两个读数）。
 * `turns` 必须等于 `windowTotals().activities`（canonical 回合数，测试锁死）。
 */
export interface TokenRollupWindow {
  turns: number;
  turnsWithLlm: number;
  byTurn: TurnTokenRow[];
  byAgent: TokenRollupGroup[];
  byType: TokenRollupGroup[];
}

export class SqliteActivityRepo {
  constructor(private db: DatabaseSync) {}

  /**
   * 窗口用量汇总（派生视图）。`[since, until)` 左闭右开，与基线快照同口径。
   *
   * 一次分组查询拿全量，避免两套 SQL 漂移：行数 / token / 工具数 / 未收口数都
   * 来自同一个子查询（`ACTIVITY_DERIVED_COLS` + `ACTIVITY_DERIVED_FROM`）。
   */
  windowTotals(opts: { since: string; until: string }): ActivityWindowTotals {
    const rows = this.db.prepare(
      `SELECT t.type AS type,
              COUNT(*) AS n,
              CAST(COALESCE(SUM(t.total_tokens), 0) AS INTEGER) AS tokens,
              CAST(COALESCE(SUM(t.total_tools), 0) AS INTEGER) AS tools,
              SUM(CASE WHEN t.total_tokens > 0 THEN 1 ELSE 0 END) AS with_tokens,
              SUM(CASE WHEN t.ended_at IS NOT NULL THEN 1 ELSE 0 END) AS ended
       FROM (
         SELECT a.type AS type, ${ACTIVITY_DERIVED_COLS}
         ${ACTIVITY_DERIVED_FROM}
         WHERE a.started_at >= ? AND a.started_at < ?
       ) t
       GROUP BY t.type`,
    ).all(opts.since, opts.until) as Record<string, unknown>[];

    let activities = 0;
    let ended = 0;
    let totalTokens = 0;
    let totalTools = 0;
    let withTokens = 0;
    const byType: ActivityWindowTotals['byType'] = [];
    for (const r of rows) {
      const n = Number(r['n'] ?? 0);
      const tokens = Number(r['tokens'] ?? 0);
      const tools = Number(r['tools'] ?? 0);
      const endedN = Number(r['ended'] ?? 0);
      activities += n;
      ended += endedN;
      totalTokens += tokens;
      totalTools += tools;
      withTokens += Number(r['with_tokens'] ?? 0);
      byType.push({ type: String(r['type']), activities: n, totalTokens: tokens, totalTools: tools, notClosed: n - endedN });
    }
    byType.sort((a, b) => b.activities - a.activities || a.type.localeCompare(b.type));
    return { activities, ended, notClosed: activities - ended, totalTokens, totalTools, withTokens, byType };
  }

  /** 窗口内 LLM 调用用量（明细唯一介质：`agent_activity_logs.metadata` 的 `llm_request` 行）。 */
  llmUsage(opts: { since: string; until: string }): LlmUsageWindow {
    const r = this.db.prepare(
      `SELECT COUNT(*) AS calls,
              AVG(json_extract(metadata, '$.promptTokens')) AS avg_prompt,
              AVG(json_extract(metadata, '$.outputTokens')) AS avg_output,
              CAST(COALESCE(SUM(json_extract(metadata, '$.promptTokens')), 0) AS INTEGER) AS sum_prompt,
              CAST(COALESCE(SUM(json_extract(metadata, '$.outputTokens')), 0) AS INTEGER) AS sum_output,
              CAST(COALESCE(SUM(json_extract(metadata, '$.cacheReadTokens')), 0) AS INTEGER) AS sum_cache_read,
              AVG(json_extract(metadata, '$.cacheHitRate')) AS avg_cache_hit,
              SUM(CASE WHEN json_extract(metadata, '$.success') = 0 THEN 1 ELSE 0 END) AS failed,
              SUM(CASE WHEN json_extract(metadata, '$.promptTokens') IS NULL THEN 1 ELSE 0 END) AS no_prompt
       FROM agent_activity_logs
       WHERE type = 'llm_request' AND created_at >= ? AND created_at < ?`,
    ).get(opts.since, opts.until) as Record<string, unknown> | undefined;
    const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
    return {
      calls: Number(r?.['calls'] ?? 0),
      avgPromptTokens: num(r?.['avg_prompt']),
      avgOutputTokens: num(r?.['avg_output']),
      sumPromptTokens: Number(r?.['sum_prompt'] ?? 0),
      sumOutputTokens: Number(r?.['sum_output'] ?? 0),
      sumCacheReadTokens: Number(r?.['sum_cache_read'] ?? 0),
      avgCacheHitRate: num(r?.['avg_cache_hit']),
      failedCalls: Number(r?.['failed'] ?? 0),
      callsWithoutPromptDetail: Number(r?.['no_prompt'] ?? 0),
    };
  }

  /**
   * 按回合 / 按 agent / 按类型的 token rollup（R13-T1）—— 口径与归属见 `TokenRollupWindow`
   * 的注释。一次分组查询拿 byTurn（含 0 调用回合 ⇒ `byTurn.length === turns`），
   * byAgent / byType 由同一批行在 JS 里汇总。
   */
  tokenRollup(opts: { since: string; until: string }): TokenRollupWindow {
    const rows = this.db.prepare(
      `SELECT a.id AS activity_id, a.agent_id, a.type, a.label, a.started_at,
              COUNT(l.id) AS calls,
              CAST(COALESCE(SUM(json_extract(l.metadata, '$.promptTokens')), 0) AS INTEGER) AS prompt,
              CAST(COALESCE(SUM(json_extract(l.metadata, '$.outputTokens')), 0) AS INTEGER) AS output,
              CAST(COALESCE(SUM(json_extract(l.metadata, '$.cacheReadTokens')), 0) AS INTEGER) AS cache_read
       FROM agent_activities a
       LEFT JOIN agent_activity_logs l
         ON l.activity_id = a.id AND l.type = 'llm_request'
       WHERE a.started_at >= ? AND a.started_at < ?
       GROUP BY a.id, a.agent_id, a.type, a.label, a.started_at
       ORDER BY a.started_at, a.id`,
    ).all(opts.since, opts.until) as Record<string, unknown>[];

    const byTurn: TurnTokenRow[] = rows.map(r => ({
      activityId: String(r['activity_id']),
      agentId: String(r['agent_id']),
      type: String(r['type']),
      label: String(r['label']),
      startedAt: String(r['started_at']),
      llmCalls: Number(r['calls'] ?? 0),
      promptTokens: Number(r['prompt'] ?? 0),
      outputTokens: Number(r['output'] ?? 0),
      cacheReadTokens: Number(r['cache_read'] ?? 0),
    }));

    const rollup = (keyOf: (t: TurnTokenRow) => string): TokenRollupGroup[] => {
      const groups = new Map<string, TokenRollupGroup>();
      for (const t of byTurn) {
        const key = keyOf(t);
        let g = groups.get(key);
        if (!g) {
          g = { key, turns: 0, turnsWithLlm: 0, llmCalls: 0, promptTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
          groups.set(key, g);
        }
        g.turns += 1;
        if (t.llmCalls > 0) g.turnsWithLlm += 1;
        g.llmCalls += t.llmCalls;
        g.promptTokens += t.promptTokens;
        g.outputTokens += t.outputTokens;
        g.cacheReadTokens += t.cacheReadTokens;
      }
      return [...groups.values()].sort((a, b) => b.promptTokens - a.promptTokens || a.key.localeCompare(b.key));
    };

    return {
      turns: byTurn.length,
      turnsWithLlm: byTurn.filter(t => t.llmCalls > 0).length,
      byTurn,
      byAgent: rollup(t => t.agentId),
      byType: rollup(t => t.type),
    };
  }

  /**
   * C8-P2：收口「僵尸活动」——`ended_at` 仍为空、但**触发它的 mailbox 行已终态**的行。
   *
   * 判据与 WorkUnit 纠偏同源：触发这件事的东西已经结束了，它就不可能“还在进行”。
   * 2026-11-14 真机：这类行积了 3269 条，UI 一度拿它们派生“进行中”——那是在用
   * 第二套事实回答一个已经由台账回答的问题。现在它们会被收口，"在跑"只认台账。
   *
   * @returns 收口条数（供启动日志，不静默）
   */
  /**
   * C9-B（删机制）：这里曾经有一个 C8-P2 的「僵尸活动收口」方法（`closeOrphansAgainstTerminalMailbox`，已删）—— 给
   * 「触发它的 mailbox 行已终态」的未收口 activity 补写 `ended_at`，好让
   * 「`ended_at` 为空 = 还在跑」这个错误读法看起来成立。那个读法已全仓删掉
   * （「在跑」只认 `work_units`），于是“帮事件扮成状态”的后台写也一并删掉：
   * **没有结束就是没有结束**。契约见 docs/architecture/derived-views.md。
   */
  insertActivity(data: {
    id: string;
    agentId: string;
    type: string;
    label: string;
    taskId?: string;
    mailboxItemId?: string;
    startedAt: string;
    workUnitRef?: string | null;
  }): void {
    this.db
      .prepare(
        'INSERT INTO agent_activities (id, agent_id, mailbox_item_id, type, label, task_id, started_at, work_unit_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        data.id,
        data.agentId,
        data.mailboxItemId ?? null,
        data.type,
        data.label,
        data.taskId ?? null,
        data.startedAt,
        data.workUnitRef ?? null,
        now(),
      );
  }

  /**
   * C10-0E（G8）：「活动结束/更正」的唯一写路径 —— 追加一条 activity_end 事件。
   * seq 与 work_unit_ref 都由子查询派生（与 insertActivityLog 同源），调用方不再传一遍。
   * metadata 用内联 JSON、**不做 blob 外置**：读侧派生靠 json_extract 取字段，
   * 外置指针会让派生静默落空；payload 有界（core 把 summary 截到 500 字符）。
   */
  appendActivityEnd(
    activityId: string,
    end: { endedAt: string; totalTokens: number; totalTools: number; success: boolean; summary?: string; keywords?: string }
  ): void {
    this.db
      .prepare(
        'INSERT INTO agent_activity_logs (activity_id, seq, type, content, metadata, work_unit_ref, created_at) ' +
          'VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM agent_activity_logs WHERE activity_id = ?), ?, ?, ?, (SELECT work_unit_ref FROM agent_activities WHERE id = ?), ?)'
      )
      .run(activityId, activityId, 'activity_end', end.summary ?? '', toJson(end), activityId, now());
  }

  insertActivityLog(data: {
    activityId: string;
    seq: number;
    type: string;
    content: string;
    metadata?: Record<string, unknown>;
  }): void {
    this.db
      .prepare(
        // C9-B：日志的 `work_unit_ref` 从**所属 activity 行**继承 —— 一条日志不可能属于
        // 与开启它的那轮不同的工作。用子查询取值而不是让调用方再传一遍：同一事实只有
        // 一个写者，两边永远不会漂。
        'INSERT INTO agent_activity_logs (activity_id, seq, type, content, metadata, work_unit_ref, created_at) ' +
          'VALUES (?, ?, ?, ?, ?, (SELECT work_unit_ref FROM agent_activities WHERE id = ?), ?)'
      )
      .run(
        data.activityId,
        data.seq,
        data.type,
        data.content,
        projectJson(toJson(data.metadata ?? {})),
        data.activityId,
        now(),
      );
  }

  queryActivities(
    agentId: string,
    opts?: { type?: string; limit?: number; before?: string; taskId?: string }
  ): ActivityRecord[] {
    const conditions = ['agent_id = ?'];
    const params: SqlParams = [agentId];

    if (opts?.type) {
      const types = opts.type.split(',').map(t => t.trim()).filter(Boolean);
      if (types.length > 0) {
        conditions.push(`type IN (${types.map(() => '?').join(',')})`);
        params.push(...types);
      }
    }
    if (opts?.taskId) {
      conditions.push('task_id = ?');
      params.push(opts.taskId);
    }
    if (opts?.before) {
      conditions.push('started_at < ?');
      params.push(opts.before);
    }

    const limit = opts?.limit ?? 30;
    params.push(limit);

    const sql = `SELECT * FROM (${ACTIVITY_CURRENT_SELECT}) WHERE ${conditions.join(' AND ')} ORDER BY started_at DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    const mapped = rows.map(r => this.mapActivity(r));
    return this.attachLlmUsage(mapped);
  }

  /**
   * 逐活动补上 LLM 用量三列（output / tok-s / basis）。一条 SQL 拿完全部活动，
   * 不在循环里发查询。口径与 `session-cache-metrics.ts` 的 `aggregateSessionCache`
   * 同源：output = Σ `llm_request.outputTokens`；速度优先 generation 计时、回退
   * request 墙钟，且只统计 provider 真的报了 usage 的行（没报 = 没测量，不是 0）。
   */
  private attachLlmUsage(activities: ActivityRecord[]): ActivityRecord[] {
    if (activities.length === 0) return activities;
    const placeholders = activities.map(() => '?').join(',');
    const rows = this.db.prepare(`
      SELECT l.activity_id                                    AS activity_id,
             json_extract(l.metadata, '$.outputTokens')       AS output,
             json_extract(l.metadata, '$.durationMs')         AS duration_ms,
             json_extract(l.metadata, '$.generationDurationMs') AS generation_ms,
             json_extract(l.metadata, '$.promptTokens')       AS prompt,
             json_extract(l.metadata, '$.cacheReadTokens')    AS cache_read,
             json_extract(l.metadata, '$.cacheWriteTokens')   AS cache_write
        FROM agent_activity_logs l
       WHERE l.type = 'llm_request'
         AND l.activity_id IN (${placeholders})
       ORDER BY l.id
    `).all(...activities.map(a => a.id)) as Array<Record<string, unknown>>;
    const byActivity = new Map<string, Array<Record<string, unknown>>>();
    for (const r of rows) {
      const id = String(r['activity_id']);
      const list = byActivity.get(id);
      if (list) list.push(r); else byActivity.set(id, [r]);
    }
    for (const a of activities) {
      const list = byActivity.get(a.id);
      if (!list || list.length === 0) continue;
      let output = 0;
      let turnOutput = 0, turnRequestMs = 0, turnGenerationMs = 0, turnGenerationOutput = 0;
      for (const r of list) {
        const out = Number(r['output'] ?? 0);
        const dur = Number(r['duration_ms'] ?? 0);
        const gen = Number(r['generation_ms'] ?? 0);
        const prompt = Number(r['prompt'] ?? 0);
        const read = Number(r['cache_read'] ?? 0);
        const write = Number(r['cache_write'] ?? 0);
        output += Number.isFinite(out) ? out : 0;
        // reported gate：provider 真报了 usage 才进速度分母（与页脚同口径）。
        const reported = (prompt > 0 || read > 0 || write > 0 || (Number.isFinite(out) && out > 0));
        if (!reported) continue;
        turnOutput += Number.isFinite(out) ? out : 0;
        turnRequestMs += Number.isFinite(dur) ? dur : 0;
        if (gen > 0 && out > 0) { turnGenerationMs += gen; turnGenerationOutput += out; }
      }
      a.llmOutputTokens = output;
      if (turnGenerationMs > 0 && turnGenerationOutput > 0) {
        a.llmTokensPerSec = Math.round((turnGenerationOutput / (turnGenerationMs / 1000)) * 10) / 10;
        a.llmTokensPerSecBasis = 'generation';
      } else if (turnRequestMs > 0 && turnOutput > 0) {
        a.llmTokensPerSec = Math.round((turnOutput / (turnRequestMs / 1000)) * 10) / 10;
        a.llmTokensPerSecBasis = 'request';
      } else {
        a.llmTokensPerSec = null;
        a.llmTokensPerSecBasis = null;
      }
    }
    return activities;
  }

  getActivityLogs(activityId: string): ActivityLogRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_activity_logs WHERE activity_id = ? ORDER BY seq ASC')
      .all(activityId) as Record<string, unknown>[];
    return rows.map(r => ({
      id: r['id'] as number,
      activityId: r['activity_id'] as string,
      seq: r['seq'] as number,
      type: r['type'] as string,
      content: r['content'] as string,
      metadata: fromJson<Record<string, unknown>>(r['metadata'] as string) ?? {},
      createdAt: r['created_at'] as string,
    }));
  }

  getActivity(activityId: string): ActivityRecord | null {
    const r = this.db.prepare(`SELECT * FROM (${ACTIVITY_CURRENT_SELECT}) WHERE id = ?`).get(activityId) as Record<string, unknown> | undefined;
    return r ? this.mapActivity(r) : null;
  }

  getByMailboxItemId(mailboxItemId: string): ActivityRecord | null {
    const r = this.db.prepare(`SELECT * FROM (${ACTIVITY_CURRENT_SELECT}) WHERE mailbox_item_id = ? LIMIT 1`).get(mailboxItemId) as Record<string, unknown> | undefined;
    return r ? this.mapActivity(r) : null;
  }

  getByMailboxItemIds(ids: string[]): Map<string, ActivityRecord> {
    const result = new Map<string, ActivityRecord>();
    if (ids.length === 0) return result;
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM (${ACTIVITY_CURRENT_SELECT}) WHERE mailbox_item_id IN (${placeholders})`)
      .all(...ids) as Record<string, unknown>[];
    for (const r of rows) {
      const rec = this.mapActivity(r);
      if (rec.mailboxItemId) result.set(rec.mailboxItemId, rec);
    }
    return result;
  }

  searchActivities(
    agentId: string,
    query: string,
    opts?: { limit?: number }
  ): ActivityRecord[] {
    const limit = opts?.limit ?? 10;
    const terms = query.toLowerCase().split(/\s+/).filter(t => t.length > 1);
    if (terms.length === 0) return [];

    const conditions = ['agent_id = ?'];
    const params: SqlParams = [agentId];

    const searchClauses = terms.map(() =>
      "(LOWER(summary) LIKE '%' || ? || '%' OR LOWER(keywords) LIKE '%' || ? || '%' OR LOWER(label) LIKE '%' || ? || '%')"
    );
    conditions.push(`(${searchClauses.join(' AND ')})`);
    for (const t of terms) {
      params.push(t, t, t);
    }

    params.push(limit);
    const sql = `SELECT * FROM (${ACTIVITY_CURRENT_SELECT}) WHERE ${conditions.join(' AND ')} ORDER BY started_at DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map(r => this.mapActivity(r));
  }

  private mapActivity(r: Record<string, unknown>): ActivityRecord {
    return {
      id: r['id'] as string,
      agentId: r['agent_id'] as string,
      mailboxItemId: (r['mailbox_item_id'] as string | null) ?? undefined,
      type: r['type'] as string,
      label: r['label'] as string,
      taskId: r['task_id'] as string | null,
      startedAt: r['started_at'] as string,
      endedAt: r['ended_at'] as string | null,
      workUnitRef: (r['work_unit_ref'] as string | null) ?? null,
      totalTokens: (r['total_tokens'] as number) ?? 0,
      totalTools: (r['total_tools'] as number) ?? 0,
      success: (r['success'] as number) !== 0,
      summary: (r['summary'] as string) ?? '',
      keywords: (r['keywords'] as string) ?? '',
      createdAt: r['created_at'] as string,
    };
  }
}

// ─── Unified Execution Stream Repo ──────────────────────────────────────────

export interface ExecutionStreamRow {
  id: string;
  sourceType: string;
  sourceId: string;
  agentId: string;
  seq: number;
  type: string;
  content: string;
  metadata: Record<string, unknown>;
  executionRound: number | null;
  /** C9-B：这一条事件属于哪一轮（可空）。 */
  workUnitRef?: string | null;
  createdAt: string;
}

interface BufferedStreamRow {
  id: string;
  sourceType: string;
  sourceId: string;
  agentId: string;
  seq: number;
  type: string;
  content: string;
  metadataJson: string;
  executionRound: number | null;
  /** C9-B：这一条事件属于哪一轮（可空）。 */
  workUnitRef: string | null;
  createdAt: string;
}

export class SqliteExecutionStreamRepo {
  /**
   * Events are buffered and written one transaction per batch instead of one
   * commit per event — see stream-write-batcher.ts for the measurements.
   */
  private readonly batcher: StreamWriteBatcher<BufferedStreamRow>;

  constructor(private db: DatabaseSync) {
    this.batcher = new StreamWriteBatcher<BufferedStreamRow>({
      writer: rows => this.writeBatch(rows),
    });
  }

  private writeBatch(rows: BufferedStreamRow[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.prepare(
      'INSERT INTO execution_stream_logs (id, source_type, source_id, agent_id, seq, type, content, metadata, work_unit_ref, execution_round, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    let began = false;
    try {
      // Join an already-open outer transaction instead of nesting into it.
      try { this.db.exec('BEGIN IMMEDIATE'); began = true; } catch { began = false; }
      for (const r of rows) {
        stmt.run(r.id, r.sourceType, r.sourceId, r.agentId, r.seq, r.type, r.content, r.metadataJson, r.workUnitRef, r.executionRound, r.createdAt);
      }
      if (began) this.db.exec('COMMIT');
    } catch (err) {
      if (began) { try { this.db.exec('ROLLBACK'); } catch { /* already unwound */ } }
      throw err;
    }
  }

  /** Force buffered events to disk. Every read path calls this first (I1). */
  flush(): void {
    this.batcher.flush();
  }

  /** Flush and stop the flush timer (clean shutdown). */
  dispose(): void {
    this.batcher.dispose();
  }

  /** Diagnostic surface: rows actually written / batches used / still buffered. */
  stats(): { written: number; batches: number; pending: number } {
    return this.batcher.stats();
  }

  append(data: {
    sourceType: string;
    sourceId: string;
    agentId: string;
    seq: number;
    type: string;
    content: string;
    metadata?: unknown;
    executionRound?: number;
    /** C9-B：调用方已持有的身份（`Agent.turnWorkUnitRef()` / `WORK_UNIT_REF.task`）；不反推。 */
    workUnitRef?: string | null;
  }): ExecutionStreamRow {
    const id = generateId('esl');
    const ts = now();
    // Row construction stays synchronous (callers use id/createdAt immediately);
    // only the write is deferred.
    this.batcher.push({
      id,
      sourceType: data.sourceType,
      sourceId: data.sourceId,
      agentId: data.agentId,
      seq: data.seq,
      type: data.type,
      content: data.content,
      metadataJson: toJson(data.metadata ?? {}),
      executionRound: data.executionRound ?? null,
      workUnitRef: data.workUnitRef ?? null,
      createdAt: ts,
    });
    return {
      id,
      sourceType: data.sourceType,
      sourceId: data.sourceId,
      agentId: data.agentId,
      seq: data.seq,
      type: data.type,
      content: data.content,
      metadata: (data.metadata as Record<string, unknown>) ?? {},
      executionRound: data.executionRound ?? null,
      workUnitRef: data.workUnitRef ?? null,
      createdAt: ts,
    };
  }

  getBySource(sourceType: string, sourceId: string): ExecutionStreamRow[] {
    this.flush();
    const rows = this.db
      .prepare('SELECT * FROM execution_stream_logs WHERE source_type = ? AND source_id = ? ORDER BY seq ASC')
      .all(sourceType, sourceId) as Record<string, unknown>[];
    return rows.map(r => this.mapRow(r));
  }

  /**
   * 一次取多个 sourceId 的日志，按 sourceId 分组。
   *
   * 存在的理由：消息列表要在一次请求里为 N 条消息取过程，逐条 `getBySource`
   * 就是 N 次 `flush()` + N 次索引查找（实测单次 11ms，36 条就 400ms+，
   * 把首屏拖慢）。批量版本只 flush 一次、一条 SQL 拿完。
   */
  getBySources(
    sourceType: string,
    sourceIds: readonly string[],
    opts?: { flush?: boolean },
  ): Map<string, ExecutionStreamRow[]> {
    const out = new Map<string, ExecutionStreamRow[]>();
    if (sourceIds.length === 0) return out;
    // 读**已结束**回合的历史日志不需要看到最新缓冲：反而会去抢正在写日志的
    // 流式写路径。调用方明确传 flush:false 时就跳过（hydrate 走的就是这条）。
    if (opts?.flush !== false) this.flush();
    // SQLite 的参数上限是 999；分块避免越界。
    const CHUNK = 400;
    for (let i = 0; i < sourceIds.length; i += CHUNK) {
      const chunk = sourceIds.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT * FROM execution_stream_logs
            WHERE source_type = ? AND source_id IN (${placeholders})
            ORDER BY source_id ASC, seq ASC`,
        )
        .all(sourceType, ...chunk) as Record<string, unknown>[];
      for (const r of rows) {
        const row = this.mapRow(r);
        const list = out.get(row.sourceId);
        if (list) list.push(row);
        else out.set(row.sourceId, [row]);
      }
    }
    return out;
  }

  getMaxSeq(sourceType: string, sourceId: string): number {
    this.flush();
    const row = this.db
      .prepare('SELECT MAX(seq) as maxSeq FROM execution_stream_logs WHERE source_type = ? AND source_id = ?')
      .get(sourceType, sourceId) as { maxSeq: number | null } | undefined;
    return row?.maxSeq ?? -1;
  }

  deleteBySource(sourceType: string, sourceId: string): void {
    // I1: flush first — otherwise buffered rows land AFTER the delete and the
    // deleted source comes back from the dead.
    this.flush();
    this.db.prepare('DELETE FROM execution_stream_logs WHERE source_type = ? AND source_id = ?').run(sourceType, sourceId);
  }

  private mapRow(r: Record<string, unknown>): ExecutionStreamRow {
    return {
      id: r['id'] as string,
      sourceType: r['source_type'] as string,
      sourceId: r['source_id'] as string,
      agentId: r['agent_id'] as string,
      seq: r['seq'] as number,
      type: r['type'] as string,
      content: r['content'] as string,
      metadata: fromJson<Record<string, unknown>>(r['metadata'] as string) ?? {},
      executionRound: r['execution_round'] as number | null,
      createdAt: r['created_at'] as string,
    };
  }
}

// ─── Mailbox persistence ──────────────────────────────────────────────────────

export interface MailboxItemRow {
  id: string;
  agentId: string;
  sourceType: string;
  priority: number;
  status: string;
  payload: Record<string, unknown>;
  metadata: Record<string, unknown>;
  queuedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  deferredUntil: string | null;
  mergedInto: string | null;
  retryCount: number;
  /** P0：认领者标识（未认领为 null）。 */
  claimedBy?: string | null;
  /** P0：租约到期时间（未认领为 null）。 */
  leaseUntil?: string | null;
  /** P0：幂等键（无幂等语义的项为 null）。 */
  dedupKey?: string | null;
  /** C2：信封（JSON 原文；旧行为 null）。 */
  envelope?: string | null;
  /** C2：`envelope.messageId` 的投影（唯一性由 `uq_mailbox_agent_message` 裁决）。 */
  messageId?: string | null;
  /** C2：信号类别（六类闭集）。 */
  signalClass?: string | null;
  /** C2：投递意图。 */
  intent?: string | null;
  /** C2：`work_unit_ref`（本卡恒 null，C7 才有写者）。 */
  workUnitRef?: string | null;
  /** C2：退信原因（`status='bounced'` 时必填）。 */
  dropReason?: string | null;
  /** C2：catch-all 概览项 id（C3 写值）。 */
  bounceTarget?: string | null;
}

/**
 * P1.x (c)：按幂等键只读查询既有行的结果 —— **只含判定所需的五个字段**。
 *
 * 刻意不回传 `payload` / `metadata`：投递方在 `enqueue` 热路径上只需据此判定
 * 「新增 / 幂等抑制 / 复用原行回队」，全量负载由调用方自己构造的 item 提供。
 */
export interface MailboxDedupRow {
  id: string;
  status: string;
  claimedBy: string | null;
  leaseUntil: string | null;
  queuedAt: string;
}

/**
 * 第六刀 C3：`message_route()` / catch-all 概览的行形状。
 *
 * 只含结构列，不含 `payload` —— 取证问的是「投到哪 / 为什么没投到」，
 * 那是信封与状态列回答的问题，不是内容回答的。
 */
export interface MailboxRouteRow {
  id: string;
  agentId: string;
  status: string;
  envelope: string | null;
  messageId: string | null;
  signalClass: string | null;
  intent: string | null;
  dropReason: string | null;
  bounceTarget: string | null;
  queuedAt: string;
  completedAt: string | null;
}

export class SqliteMailboxRepo {
  constructor(private db: DatabaseSync) {}

  /**
   * 持久化一个 item。`dedupKey` 非空时依赖部分唯一索引 `uq_mailbox_agent_dedup`
   * 拒绝重复行（P0 幂等键，根因 #5）。
   *
   * 用 `ON CONFLICT DO NOTHING`（而非原先的 `INSERT OR REPLACE`）有两个原因：
   * 1. 重复投递必须**被拒**（不产生第二行），而不是覆盖已有行；
   * 2. `OR REPLACE` 会先 DELETE 命中行再 INSERT，会把已有的认领/租约状态一并抹掉。
   *
   * @returns true = 本次插入成功；false = 重复（id 或 dedup_key 冲突）被拒。
   */
  save(item: {
    id: string;
    agentId: string;
    sourceType: string;
    priority: number;
    status: string;
    payload: Record<string, unknown>;
    metadata?: Record<string, unknown>;
    queuedAt: string;
    /** P0 幂等键；缺省 / undefined 表示不加约束（落库为 NULL）。 */
    dedupKey?: string;
    /** C2：信封原文（JSON）。缺省 = 无信封（旧调用方）。 */
    envelope?: string | null;
    /** C2：`envelope.messageId` 投影，供 `uq_mailbox_agent_message` 幂等裁决。 */
    messageId?: string | null;
    /** C2：信号类别 / 投递意图（信封的结构投影，供聚合与路由查询）。 */
    signalClass?: string | null;
    intent?: string | null;
    /** C2：退信原因（仅 `status='bounced'` 写）。 */
    dropReason?: string | null;
    /** C3：catch-all 概览桶 id（退信行归集目标）。 */
    bounceTarget?: string | null;
    /**
     * C8：入队即已知的身份（与行同时写入）。
     *
     * C10-0B：**入队是这一列的唯一写者**。曾经存在一条「后补身份」的 UPDATE
     * 路径（先入队、再改写这列），它不碰内存里的 item —— 而决策台账读的是内存，
     * 于是同一行在库里带身份、在台账里永远 NULL。那条路径已删除。
     */
    workUnitRef?: string | null;
  }): boolean {
    const res = this.db
      .prepare(
        // `work_unit_ref` 在这里**也要写**：C8 之后它是入队参数，入队那一刻就已知。
        // 2026-11-14 真机证据：生产者（task/requirement/mention/review_request）
        // 都传了 `workUnitRef`，但 INSERT 不写这一列，于是取消投递带上了
        // `invalidatesPremise:true` 却 `ref=NULL` —— 事实有标志、没身份，
        // `turn-delta` 按 ref 匹配永远匹配不到，矛盾分支依旧不可达。
        //
        // C10-0B：INSERT 是这一列的**唯一**写点；任何“入队后再 UPDATE 这一列”的
        // 路径都是第二个建适点（已全部删除）。
        `INSERT INTO mailbox_items (id, agent_id, source_type, priority, status, payload, metadata, queued_at, dedup_key,
                                    envelope, message_id, signal_class, intent, drop_reason, bounce_target, work_unit_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`
      )
      .run(
        item.id, item.agentId, item.sourceType, item.priority,
        item.status, projectJson(toJson(item.payload)), projectJson(toJson(item.metadata ?? {})),
        item.queuedAt, item.dedupKey ?? null,
        item.envelope ?? null, item.messageId ?? null,
        item.signalClass ?? null, item.intent ?? null, item.dropReason ?? null,
        item.bounceTarget ?? null,
        item.workUnitRef ?? null,
      );
    return ((res as { changes?: number }).changes ?? 0) === 1;
  }

  /**
   * C2（V5）：按 `(agent, messageId)` 查既有的**非退信**行。
   *
   * 只回传判定需要的最小字段（不拉 payload）——它在入队热路径上被调用。
   * 退信行被排除：它们记录的是「这次没投进去」，不是同一消息的第二份。
   */
  findByMessageId(agentId: string, messageId: string): MailboxDedupRow | undefined {
    const row = this.db
      .prepare(
        `SELECT id, status, claimed_by AS claimedBy, lease_until AS leaseUntil, queued_at AS queuedAt
           FROM mailbox_items
          WHERE agent_id = ? AND message_id = ? AND status NOT IN ('bounced','catch_all')
          LIMIT 1`,
      )
      .get(agentId, messageId) as MailboxDedupRow | undefined;
    return row;
  }

  /**
   * 第六刀 C3：`message_route(messageId)` 的**只读**取证入口。
   *
   * 不区分退信行与非退信行：取证要的就是「这条消息最后怎么了」。同一 messageId 可能同时有
   * 1 条正经行 + N 条退信行（重投多次），所以返回数组而不是单行：只返回一行会让人误以为「只发生过一次」。
   * 新→旧排序，调用方取第一条即最近一次。
   *
   * 不拉 `payload`：路由事实全在结构列上（信封 / signal_class / intent / 状态 / 原因）。
   */
  findRouteByMessageId(agentId: string, messageId: string, limit = 10): MailboxRouteRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, agent_id AS agentId, status, envelope, message_id AS messageId,
                signal_class AS signalClass, intent, drop_reason AS dropReason,
                bounce_target AS bounceTarget, queued_at AS queuedAt, completed_at AS completedAt
           FROM mailbox_items
          WHERE agent_id = ? AND message_id = ?
          ORDER BY queued_at DESC, id DESC
          LIMIT ?`,
      )
      .all(agentId, messageId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r['id'] as string,
      agentId: r['agentId'] as string,
      status: normalizeSignalStatus(r['status'] as string),
      envelope: (r['envelope'] as string | null) ?? null,
      messageId: (r['messageId'] as string | null) ?? null,
      signalClass: (r['signalClass'] as string | null) ?? null,
      intent: (r['intent'] as string | null) ?? null,
      dropReason: (r['dropReason'] as string | null) ?? null,
      bounceTarget: (r['bounceTarget'] as string | null) ?? null,
      queuedAt: r['queuedAt'] as string,
      completedAt: (r['completedAt'] as string | null) ?? null,
    }));
  }

  /**
   * 第六刀 C3：catch-all 概览**唯一读入口**。
   *
   * 判据是 `bounce_target = ?` 而不是 `status = 'catch_all'`：归集桶是结构事实，
   * 状态只是它的一个簇。这样即便归集前（`bounced`）也已经能查出「它将被归到哪个概览」，
   * 且归集是幂等的（重复归集不改行数）。
   *
   * `legacyDropped` 计数单独回：历史 `dropped` 行没有 `bounce_target`，不在归集桶里 ——
   * 它们保留只读且不被回填，所以概览看不到它们。这是**诚实的缺陷记录**：旧行的原因
   * 已经永久丢失，把它伪装成归集行只会造出第二份谎言。
   */
  listCatchAll(agentId: string, limit = 100): { items: MailboxRouteRow[]; legacyDropped: number } {
    const catchAll = catchAllTargetOf(agentId);
    const rows = this.db
      .prepare(
        `SELECT id, agent_id AS agentId, status, envelope, message_id AS messageId,
                signal_class AS signalClass, intent, drop_reason AS dropReason,
                bounce_target AS bounceTarget, queued_at AS queuedAt, completed_at AS completedAt
           FROM mailbox_items
          WHERE agent_id = ? AND bounce_target = ?
          ORDER BY queued_at DESC, id DESC
          LIMIT ?`,
      )
      .all(agentId, catchAll, limit) as Array<Record<string, unknown>>;
    const legacy = this.db
      .prepare("SELECT COUNT(*) AS n FROM mailbox_items WHERE agent_id = ? AND status = 'dropped'")
      .get(agentId) as { n: number } | undefined;
    return {
      items: rows.map((r) => ({
        id: r['id'] as string,
        agentId: r['agentId'] as string,
        status: normalizeSignalStatus(r['status'] as string),
        envelope: (r['envelope'] as string | null) ?? null,
        messageId: (r['messageId'] as string | null) ?? null,
        signalClass: (r['signalClass'] as string | null) ?? null,
        intent: (r['intent'] as string | null) ?? null,
        dropReason: (r['dropReason'] as string | null) ?? null,
        bounceTarget: (r['bounceTarget'] as string | null) ?? null,
        queuedAt: r['queuedAt'] as string,
        completedAt: (r['completedAt'] as string | null) ?? null,
      })),
      legacyDropped: legacy?.n ?? 0,
    };
  }

  /**
   * 原子认领（P0 · 根因 #2）：把 item 由 `queued` 抢到 `processing`，并写入认领者与租约。
   *
   * 条件写保证**唯一胜者**：仅当该项仍为 `queued` 且未被有效租约持有（`claimed_by` 为空
   * 或租约已过期）时，`changes === 1`。并发调用只有一个能拿到 `true`。
   * `nowIso` 作为「当前时间」上界用于租约过期判定。
   */
  claimItem(itemId: string, ownerId: string, leaseUntil: string, nowIso: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE mailbox_items
            SET status = 'processing', started_at = ?, claimed_by = ?, lease_until = ?
          WHERE id = ?
            AND status = 'queued'
            AND (claimed_by IS NULL OR lease_until IS NULL OR lease_until < ?)`
      )
      .run(nowIso, ownerId, leaseUntil, itemId, nowIso);
    if (((res as { changes?: number }).changes ?? 0) === 1) {
      // 认领成功 = **这个回合开始了**，所以台账必须在同一个执行点说 running。
      //
      // 实测根因（2026-11-26 活探针 razor-verify-0006）：外部信号的回合真跑了 7 次模型
      // 调用 + 7 组工具调用，而 `work_units` 那行仍是 `idle`、`claimed_by` 空 ——
      // `work_status` 把正在输出的回合报成「没人在干活」。台账撒谎与回合空转是同一类
      // 缺陷：事实被声明、执行点缺失。
      //
      // 为什么在这里而不是某个 sourceType 分支：本方法是「回合开始」的唯一写者
      // （status/started_at/claimed_by/lease_until 同一条件写）。认领即开始，
      // 所以这一处覆盖**所有**邮箱类型，不必给外部信号开特例。
      // 口径与 chat 路径一致：`ensure` 对已存在的行什么都不做，撞上已收口的 idle 行
      // 必须显式拉回，否则重试 / 同轮重入会让台账停在 idle。
      this.markTurnRunning(itemId, ownerId);
      return true;
    }

    // 未胜出有两种可能，必须区分开：
    //  a) 行存在、但被有效租约持有或状态不允许 → 认领失败（唯一胜者语义，必须拒绝）；
    //  b) 行**根本不存在**（该 item 从未落库：持久化抛错被适配器吞掉，或在
    //     setPersistence 接线之前就已入队）→ 放行（fail-open）。否则这条消息会被
    //     **静默跳过**，比 P0 之前更糟（旧行为不依赖 DB 行即可处理）。
    //     fail-open 不会引入重复处理：重复投递已在 enqueue 层被幂等键显式拒绝。
    const exists = this.db.prepare('SELECT 1 FROM mailbox_items WHERE id = ? LIMIT 1').get(itemId);
    if (!exists) {
      log.warn('Claim on unpersisted mailbox item — allowing local processing (fail-open)', {
        itemId, ownerId,
      });
      return true;
    }
    return false;
  }

  /**
   * 回合开始 ⇒ 台账说 running。`claimItem` 胜出后的同一步，不对外暴露第二个入口。
   *
   * 复用 `SqliteWorkUnitRepo`（work_units 的唯一写者），绝不在这里另写 UPDATE ——
   * 状态机校验、status_transitions 留痕、并发条件写都在那边，绕过去就是第二写者。
   *
   * 失败不吞掉真相也不丢消息：认领已经成功，回合必须继续跑；台账写不进去是**可行动的
   * 结构化告警**（带 itemId / ref），不是静默降级。
   */
  private markTurnRunning(itemId: string, ownerId: string): void {
    try {
      const row = this.db
        .prepare('SELECT work_unit_ref AS ref FROM mailbox_items WHERE id = ?')
        .get(itemId) as { ref?: string | null } | undefined;
      const ref = row?.ref;
      // 只记录、不欠回合的信号没有 work unit —— 那是路径事实，不是缺陷。
      if (!ref) return;
      const units = new SqliteWorkUnitRepo(this.db);
      const current = units.getByRef(ref);
      if (!current) {
        // ref 已写进行、台账却没有对应行：生产方漏了 ensure。补建而不是假装成功。
        units.ensure({ ref, agentId: ownerId, status: 'running' } as never);
        return;
      }
      if (current.status !== 'running') units.transition(ref, 'running');
    } catch (err) {
      log.warn('Turn claimed but work unit could not be marked running — ledger may under-report', {
        itemId,
        ownerId,
        error: String(err),
      });
    }
  }

  /**
   * 续租（P0 租约机制）：仅当认领者仍是 `ownerId` 且该项在 `processing` 时成功。
   * 返回 false 表示**租约已丢**（被回收或转手）：调用方应视为自己不再是合法认领者。
   */
  renewLease(itemId: string, ownerId: string, leaseUntil: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE mailbox_items
            SET lease_until = ?
          WHERE id = ? AND claimed_by = ? AND status = 'processing'`
      )
      .run(leaseUntil, itemId, ownerId);
    return ((res as { changes?: number }).changes ?? 0) === 1;
  }

  /** 释放认领（幂等）。只释放**本人**持有的认领，不会误清其它实例的状态。 */
  releaseClaim(itemId: string, ownerId: string): void {
    this.db
      .prepare("UPDATE mailbox_items SET claimed_by = NULL, lease_until = NULL WHERE id = ? AND claimed_by = ?")
      .run(itemId, ownerId);
  }

  /**
   * P1.x (a)(b)(d)：**无条件**把既有行回队（复用原行，不新增行）。
   *
   * 语义 = `status='queued'` + 清 `claimed_by`/`lease_until`/`started_at`/`completed_at`
   * + **刷新 `queued_at`**。一条写路径同时覆盖本卡三处缺口：
   *  - (a) 同键冲突复用原行回队：不触发 `uq_mailbox_agent_dedup` 唯一键拒绝、不产生第二行；
   *  - (b) 回队必须刷新 `queued_at`：否则重启时 `recoverStaleItems` 会按
   *        `MAILBOX_QUEUED_TTL_MS` 把刚回队的行判 expired → dropped（= 白修）；
   *  - (d) 启动清理把 strict-state 孤儿行/过期租约行回队时同样需要上面两点。
   *
   * ⚠️ 与 `releaseClaim(itemId, ownerId)` 的**根本区别：不校验认领者**。
   * 回队的语义本就是「跨实例接管」：重启后的新实例（`ownerId = agentId#pid#seq` 已变）
   * 必须能回队上一实例遗留的 `processing` 行；若改用 `releaseClaim`，其
   * `WHERE claimed_by = ?` 会因属主不匹配而 0 changes **静默 no-op**。
   *
   * `status` 守卫使本方法不会复活已收口/已合并的行（`completed` / `merged`）。
   *
   * @returns true = 命中 1 行并已回队；false = 行不存在或状态不允许回队（调用方自行决定后续）。
   */
  requeueItem(itemId: string, options?: { queuedAt?: string }): boolean {
    const res = this.db
      .prepare(
        `UPDATE mailbox_items
            SET status = 'queued', queued_at = ?, started_at = NULL, completed_at = NULL,
                claimed_by = NULL, lease_until = NULL, drop_reason = NULL, bounce_target = NULL
          WHERE id = ? AND status IN ('queued', 'processing', 'dropped', 'failed', 'bounced')`
      )
      .run(options?.queuedAt ?? now(), itemId);
    return ((res as { changes?: number }).changes ?? 0) === 1;
  }

  /**
   * P1.x (c)：按幂等键**只读**查询既有行（命中部分唯一索引 `uq_mailbox_agent_dedup`）。
   *
   * 为什么必需：`save()` 是 `INSERT … ON CONFLICT DO NOTHING`，冲突时**只回 `false`、
   * 不回传既有行**；全文件亦无任何按 `dedup_key` 的查询面。因此投递方拿不到
   * 「既有行当前处于什么状态」，无法实现「在飞 → 幂等抑制 / 未收口 → 允许补偿重投 /
   * 已收口 → 拒重投」的判定。本方法只补上这一**只读**面，不改 schema、不加索引。
   *
   * 约束（评审硬验收）：只读（无任何 INSERT/UPDATE 副作用）；查询为
   * `WHERE agent_id = ? AND dedup_key = ?`（**不得**退化为 agent 级全表扫）；
   * 只回判定所需字段（见 `MailboxDedupRow`），不回传 `payload` / `metadata`。
   */
  findByDedupKey(agentId: string, dedupKey: string): MailboxDedupRow | undefined {
    const row = this.db
      .prepare(
        `SELECT id, status, claimed_by, lease_until, queued_at
           FROM mailbox_items
          WHERE agent_id = ? AND dedup_key = ?
          LIMIT 1`
      )
      .get(agentId, dedupKey) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      id: row['id'] as string,
      status: row['status'] as string,
      claimedBy: (row['claimed_by'] as string | null) ?? null,
      leaseUntil: (row['lease_until'] as string | null) ?? null,
      queuedAt: row['queued_at'] as string,
    };
  }

  /**
   * 回收过期租约（P0 · 运行期看门狗）：把 `processing` 且租约已过期的 item 退回 `queued`，
   * 使崩溃或超时的 worker 不会永久占位。返回回收条数。
   *
   * P1.x (b)：回队同时**刷新 `queued_at`**，与 `requeueItem` 保持同一回队语义 ——
   * 否则被回收的行仍带旧时间戳，`recoverStaleItems` 在下一次启动会按
   * `MAILBOX_QUEUED_TTL_MS` 判它 expired → dropped（既有回队路径上的同一缺口）。
   */
  releaseExpiredLeases(agentId: string, nowIso: string): number {
    const res = this.db
      .prepare(
        `UPDATE mailbox_items
            SET status = 'queued', queued_at = ?, started_at = NULL, claimed_by = NULL, lease_until = NULL
          WHERE agent_id = ?
            AND status = 'processing'
            AND lease_until IS NOT NULL
            AND lease_until < ?`
      )
      .run(nowIso, agentId, nowIso);
    return (res as { changes?: number }).changes ?? 0;
  }

  /**
   * 启动清理：把**无有效租约**的残留 `processing` 行做终局处置。
   *
   * 与旧行为（无条件全清）的区别：多实例下启动不得抹掉其它实例正持有的租约，
   * 只处理「无认领」或「租约已过期」的孤儿；`lease_until` 未过期的 `processing`
   * 行不在候选集内 ⇒ **不会被清理**。
   *
   * P1.x (d) · **按类型分流**（禁止类型无关的统一处置）：
   *  - **strict-state 行**（shared `isStrictStateItem()`：`triggerExecution` / `review_request` /
   *    `requirement_update|workflow_update + actionRequired`）→ **租约感知 + 回队**
   *    （`requeueItem`：无条件清认领 + 刷 `queued_at`）。这类行承载正式状态流转，
   *    丢掉等价于「评审/任务永不执行」。
   *  - **非 strict-state 行**（`heartbeat` / `a2a_message` …）→ **维持原 `dropped` 语义，逐字不变**
   *    （下方原 SQL 原样执行）。
   *
   * 判据形态刻意采用「SELECT 候选行 + 逐条调用 shared 谓词」而不是把 strict-state 判据
   * 写成等价 SQL：该谓词含 payload 分支，用 SQL 复制会与 shared 实现双源分叉，
   * 破坏「判定逻辑单一实现」。
   *
   * `currentOwnerId`（可选）—— 「跨实例死认领即陈旧」（2026-10-15 重启僵尸修复）：
   * 被杀 worker 的 in-flight 行租约仍未到期时，上面「尊重租约」的判据会放过它，让它
   * 永远停在 processing（UI 幽灵）且租约到期后被回队再跑。调用方（启动清理/看门狗）
   * 传入自身 ownerId 后，**认领者非本实例**的行一律计为陈旧 —— 非 strict-state → drop，
   * strict-state → 回队。不传时保持既有「不误杀他人有效租约」语义。
   *
   * @returns 被判 `dropped` 的条数（回队的 strict-state 行不计入）。
   */
  /**
   * 把陈旧 `processing` 行结案 —— **写 `bounced` + `drop_reason='lease_expired'`**（第六刀 C3）。
   *
   * 名字从 `markStaleProcessingAsDropped` 改掉：`dropped` 已不是取值域，留着旧名就是
   * 一个当场说谎的标识符（它写的是 bounced，名字说 dropped）。
   *
   * 为什么原因必须**同一条 UPDATE** 写入：分两步会产生「终态已定、原因未到」的中间态，
   * 而那正是旧 `dropped` 的病理（≥28,621 行终态没有原因、也没有回声）。
   *
   * `bounce_target` 直接指向本 agent 的 catch-all 概览桶 —— 租约失效是「没投进去」的一种，
   * 必须同样在概览里恰好可见一次，而不是只活在日志里。
   *
   * @returns 被判 `bounced` 的条数（回队的 strict-state 行不计入）。
   */
  /**
   * 陈旧 `processing` 行的**唯一判据**（共享实现：写口 `markStaleProcessingAsBounced`
   * 与只读口 `countStaleProcessing` 必须回答同一个问题）。复制一份判据就是让「什么算陈旧」
   * 出现第二个写者 —— 两个调用点一旦漂移，UI 的警告条与「清理」按钮就会对不上。
   */
  private staleProcessingWhere(currentOwnerId?: string): { where: string; params: (where: string) => string[] } {
    const where =
      `agent_id = ? AND status = 'processing'
        AND (claimed_by IS NULL OR lease_until IS NULL OR lease_until < ?`
      + (currentOwnerId ? ' OR (claimed_by IS NOT NULL AND claimed_by <> ?)' : '')
      + ')';
    return {
      where,
      params: (agentId: string) => (currentOwnerId ? [agentId, new Date().toISOString(), currentOwnerId] : [agentId, new Date().toISOString()]),
    };
  }

  /**
   * 只读：这个 agent 有多少条**陈旧** `processing` 行（同一判据见上）。
   *
   * 为什么需要它：概览页的「存在异常处理中项目」告警条此前是从**前端当前可见的那一页
   * 记录**里数 `status === 'processing'` 得到的 —— 那是「一个实体的、被筛选过的一页」，
   * 却被当成「这个 agent 的邮箱状态」来回答。于是同一条事实按你点哪个实体给出不同答案。
   * 归口到服务端后，答案与「清理」按钮的作用域完全一致（清理的就是这些行）。
   */
  /**
   * 窗口内的邮箱台账计数（`[since, until)` 左闭右开，按 `queued_at`）。
   *
   * 存在理由：`mailbox_items` 是**有保留期**的表（`db-maintenance.ts` 会清终态行），
   * 所以它的全量行数天然比 `agent_decisions` / `agent_activities` 小一个量级。
   * 读数必须带上"这是被清理过的窗口计数"这一事实，否则会被误读成"少了 53 倍回合"。
   * 口径见 `docs/architecture/mailbox-system.md` §「一个回合」。
   *
   * `turnCount`（R13-T1）= 窗口的 canonical 回合数，与 `activityRepo.windowTotals().activities`
   * 同源（跑同一段 `WINDOW_TURN_COUNT_SQL`）—— **不是本表行数**。本表行数是保留期清理过的
   * 投递计数，继续走 `total`，在 costReport 里当旁证。
   */
  windowCounts(opts: { since: string; until: string }): {
    total: number;
    bySourceType: Array<{ sourceType: string; n: number }>;
    byStatus: Array<{ status: string; n: number }>;
    distinctWorkUnits: number;
    /** 窗口 canonical 回合数（`WINDOW_TURN_COUNT_SQL` 同源读口，≠ 本表行数） */
    turnCount: number;
  } {
    const total = Number(
      (this.db.prepare('SELECT COUNT(*) AS n FROM mailbox_items WHERE queued_at >= ? AND queued_at < ?')
        .get(opts.since, opts.until) as Record<string, unknown> | undefined)?.['n'] ?? 0,
    );
    const bySourceType = (
      this.db.prepare(
        `SELECT source_type AS k, COUNT(*) AS n FROM mailbox_items
          WHERE queued_at >= ? AND queued_at < ?
          GROUP BY source_type ORDER BY n DESC, k ASC`,
      ).all(opts.since, opts.until) as Record<string, unknown>[]
    ).map(r => ({ sourceType: String(r['k']), n: Number(r['n'] ?? 0) }));
    const byStatus = (
      this.db.prepare(
        `SELECT status AS k, COUNT(*) AS n FROM mailbox_items
          WHERE queued_at >= ? AND queued_at < ?
          GROUP BY status ORDER BY n DESC, k ASC`,
      ).all(opts.since, opts.until) as Record<string, unknown>[]
    ).map(r => ({ status: String(r['k']), n: Number(r['n'] ?? 0) }));
    const distinctWorkUnits = Number(
      (this.db.prepare(
        `SELECT COUNT(DISTINCT work_unit_ref) AS n FROM mailbox_items
          WHERE queued_at >= ? AND queued_at < ? AND work_unit_ref IS NOT NULL`,
      ).get(opts.since, opts.until) as Record<string, unknown> | undefined)?.['n'] ?? 0,
    );
    return { total, bySourceType, byStatus, distinctWorkUnits, turnCount: countWindowTurns(this.db, opts.since, opts.until) };
  }

  countStaleProcessing(agentId: string, currentOwnerId?: string): number {
    const { where, params } = this.staleProcessingWhere(currentOwnerId);
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM mailbox_items WHERE ${where}`)
      .get(...params(agentId)) as { cnt: number } | undefined;
    return row?.cnt ?? 0;
  }

  markStaleProcessingAsBounced(agentId: string, nowIso?: string, currentOwnerId?: string): number {
    const now = nowIso ?? new Date().toISOString();

    // 陈旧判据（SELECT 与 UPDATE 共用同一实现，不复制）：无认领 / 无租约 / 租约过期，
    // 或（仅当调用方给出 ownerId 时）认领者非本实例。
    const staleWhere =
      `agent_id = ? AND status = 'processing'
        AND (claimed_by IS NULL OR lease_until IS NULL OR lease_until < ?`
      + (currentOwnerId ? ' OR (claimed_by IS NOT NULL AND claimed_by <> ?)' : '')
      + ')';
    const params: string[] = currentOwnerId ? [agentId, now, currentOwnerId] : [agentId, now];

    // (d) 第一步：候选中属 strict-state 的行**回队**。回队后其 status 变为 'queued'，
    // 下方原 SQL 自然不再命中 ⇒ 非 strict-state 的处置路径保持逐字不变。
    try {
      const candidates = this.db
        .prepare(`SELECT id, source_type, payload FROM mailbox_items WHERE ${staleWhere}`)
        .all(...params) as Array<{ id: string; source_type: string; payload: string | null }>;
      for (const row of candidates) {
        const item = {
          sourceType: row.source_type as MailboxItemType,
          payload: (fromJson<MailboxPayload>(row.payload) ?? {}) as MailboxPayload,
        };
        if (!isStrictStateItem(item)) continue;
        this.requeueItem(row.id, { queuedAt: now });
      }
    } catch (err) {
      // 判据读取失败时**保守退化为原行为**（全量 drop），不因解析异常改变终局语义。
      log.warn('Type-split stale-processing cleanup failed — falling back to drop-only', {
        agentId, error: String(err),
      });
    }

    // 原判据逐字保留（同一实现）：非 strict-state 行（及未被回队的行）继续结案。
    // 第六刀 C3：终态从 `dropped` 改为 `bounced`，并同一条语句写入原因与概览桶。
    const catchAll = catchAllTargetOf(agentId);
    const result = this.db
      .prepare(
        `UPDATE mailbox_items
            SET status = 'bounced', drop_reason = 'lease_expired', bounce_target = ?
          WHERE ${staleWhere}`,
      )
      .run(catchAll, ...params);
    return (result as { changes?: number }).changes ?? 0;
  }

  updateStatus(itemId: string, status: string, extra?: Record<string, unknown>): void {
    const parts = ['status = ?'];
    const params: (string | number | null)[] = [status];
    if (extra?.startedAt) { parts.push('started_at = ?'); params.push(extra.startedAt as string); }
    if (extra?.completedAt) { parts.push('completed_at = ?'); params.push(extra.completedAt as string); }
    if (extra?.deferredUntil !== undefined) { parts.push('deferred_until = ?'); params.push((extra.deferredUntil as string) ?? null); }
    if (extra?.mergedInto !== undefined) { parts.push('merged_into = ?'); params.push((extra.mergedInto as string) ?? null); }
    if (extra?.retryCount !== undefined) { parts.push('retry_count = ?'); params.push(extra.retryCount as number); }
    // P0：priority 走 updateStatus（save 为幂等插入语义，不再覆盖既有行）。
    if (extra?.priority !== undefined) { parts.push('priority = ?'); params.push(extra.priority as number); }
    // 第六刀 C3：退信的两列必须能**随状态一起**写。分开写会出现「状态已是 bounced、
    // 原因还没到」的中间态，而那正是旧 `dropped` 的病理（终态行没有原因）。
    if (extra?.dropReason !== undefined) { parts.push('drop_reason = ?'); params.push((extra.dropReason as string) ?? null); }
    if (extra?.bounceTarget !== undefined) { parts.push('bounce_target = ?'); params.push((extra.bounceTarget as string) ?? null); }
    params.push(itemId);
    this.db.prepare(`UPDATE mailbox_items SET ${parts.join(', ')} WHERE id = ?`).run(...params);
  }

  getByAgent(agentId: string, options?: { status?: string; limit?: number }): MailboxItemRow[] {
    let sql = 'SELECT * FROM mailbox_items WHERE agent_id = ?';
    const params: (string | number | null)[] = [agentId];
    if (options?.status) { sql += ' AND status = ?'; params.push(options.status); }
    sql += ' ORDER BY priority ASC, queued_at ASC';
    if (options?.limit) { sql += ' LIMIT ?'; params.push(options.limit); }
    return (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map(r => this.mapRow(r));
  }

  getById(id: string): MailboxItemRow | undefined {
    const row = this.db.prepare('SELECT * FROM mailbox_items WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  /**
   * 工作记录：把已解析出的「这条记录属于哪个实体」落库。
   *
   * 只在扫描时惰性回填（`AND entity_id IS NULL`），所以：
   * - 旧库无需迁移脚本，第一次扫描后自己就填上了；
   * - 不覆盖已有值，避免读路径反向成为实体归属的第二个写者。
   */
  setEntityKeys(entries: Array<{ id: string; kind: string; entityId: string }>): void {
    if (entries.length === 0) return;
    const stmt = this.db.prepare('UPDATE mailbox_items SET entity_kind = ?, entity_id = ? WHERE id = ? AND entity_id IS NULL');
    // `node:sqlite` 的 DatabaseSync 没有 better-sqlite3 那种 transaction() 包装，
    // 批量更新自己开显式事务。
    this.db.exec('BEGIN');
    try {
      for (const r of entries) stmt.run(r.kind, r.entityId, r.id);
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* 回滚失败也要把原错误抛出去 */ }
      throw err;
    }
  }

  /**
   * 工作记录：把「逻辑上不可能有实体归属」的遥测行一次性标记为已判定。
   *
   * 旧调度器的心跳节拍在任何版本里都不属于某个实体，而 0.12.4 升级上来的库里
   * 它们的 `entity_id` 全是 NULL。逐条 `resolveEntity` 纯属浪费（真实库里单个
   * agent 就有数百到上千行），一条 UPDATE 全部覆盖 —— 之后它们既不会出现在
   * `getUnindexed()` 里，也不会进任何分组（工作记录的查询条件已排除 heartbeat）。
   */
  markUnresolvableTelemetryIndexed(agentId: string): number {
    const res = this.db
      .prepare(
        `UPDATE mailbox_items SET entity_kind = 'none', entity_id = ''
          WHERE agent_id = ? AND entity_id IS NULL AND source_type = 'heartbeat'`,
      )
      .run(agentId);
    return Number((res as { changes?: number }).changes ?? 0);
  }

  /** 工作记录：仍未判定归属的行数（>0 = 还有历史没整理完，界面必须让它可见）。 */
  countUnindexed(agentId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM mailbox_items WHERE agent_id = ? AND entity_id IS NULL')
      .get(agentId) as Record<string, unknown> | undefined;
    return Number(row?.['c'] ?? 0);
  }

  /** 工作记录：按实体键取（走 idx_mailbox_entity）。 */
  getByEntityKey(agentId: string, kind: string, entityId: string, limit = 2000): MailboxItemRow[] {
    const rows = this.db.prepare(
      // 过滤条件必须与 `countWorklogByEntityKind` / `getEntityGroups` 完全一致：
      // 左栏说「这组有 N 条」、右栏却列出 N+M 条，就是同一事实两种口径。
      `SELECT * FROM mailbox_items
        WHERE agent_id = ? AND entity_kind = ? AND entity_id = ?
          AND source_type <> 'heartbeat'
          AND NOT (entity_id = '' AND source_type = 'callback_result')
        ORDER BY queued_at DESC LIMIT ?`,
    ).all(agentId, kind, entityId, limit) as Array<Record<string, unknown>>;
    return rows.map(r => this.mapRow(r));
  }

  /**
   * 工作记录左栏：已索引行的实体聚合（走 `idx_mailbox_entity`），SQL 层分组 + 分页。
   *
   * 为什么必须在这里分组：`/api/agents/:id/mailbox?mode=groups` 原先每次请求都
   * `getHistory(limit: 5000)` 拉全量历史，再在 JS 里逐行解析实体、内存聚合。旧库里
   * `entity_id` 为 NULL 的行占多数（本机 1,639 / 3,856），而 `setEntityKeys` 的调用侧
   * 显式跳过了 `kind === 'none'`，于是「无归属」的行**永远**保持 NULL、永远重算 ——
   * 打开概览、每点一次分组都要再扫一遍全量历史并逐行查 tasks/chat_sessions。
   *
   * 这条查询把「已判定归属」（含判定为无归属的 `entity_id = ''`）交给索引；只有真正
   * 未判定的 NULL 行走 `getUnindexed()` 兜底一次，解析后落库，第二次起就只剩 SQL。
   */
  getEntityGroups(
    agentId: string,
    opts?: { limit?: number; offset?: number; status?: string },
  ): Array<{ kind: string; id: string; count: number; units: number; latestAt: string }> {
    const limit = Math.min(Math.max(opts?.limit ?? 200, 1), 500);
    const offset = Math.max(opts?.offset ?? 0, 0);
    // 状态筛选在 SQL 里就要做：否则「筛选后的分组数字」不随筛选变化，与列表互相矛盾。
    // 归一口径与读路径一致：历史 `dropped` 与当前 `bounced` 是同一个事实。
    const statusClause = opts?.status
      ? ` AND (CASE WHEN status IN ('bounced','dropped') THEN 'bounced' ELSE status END) = ?`
      : '';
    const params: (string | number)[] = [agentId];
    if (opts?.status) params.push(opts.status);
    params.push(limit, offset);
    const rows = this.db
      .prepare(
        `SELECT entity_kind AS kind, entity_id AS id, COUNT(*) AS cnt,
                COUNT(DISTINCT work_unit_ref) AS units, MAX(queued_at) AS latest,
                (SELECT x.id FROM mailbox_items x
                  WHERE x.agent_id = m.agent_id AND x.entity_kind = m.entity_kind
                    AND x.entity_id = m.entity_id
                  ORDER BY x.queued_at DESC LIMIT 1) AS sample_id
           FROM mailbox_items m
          WHERE agent_id = ? AND entity_id IS NOT NULL
            AND source_type <> 'heartbeat'
            AND NOT (entity_id = '' AND source_type = 'callback_result')${statusClause}
          GROUP BY entity_kind, entity_id
          ORDER BY latest DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      // 空串是「已判定为无归属」的哨兵（见 setEntityKeys 注释），对外统一叫 none。
      kind: String(r['kind'] ?? '') === '' ? 'none' : String(r['kind'] ?? 'none'),
      id: String(r['id'] ?? ''),
      count: Number(r['cnt'] ?? 0),
      units: Number(r['units'] ?? 0),
      latestAt: String(r['latest'] ?? ''),
      // 该组最新一行的 id：调用方用它过一遍 `resolveEntity` 取**实体名**。
      // 名字只能有这一个来源 —— 在这里按 kind 各写一套取名逻辑，就会与
      // worklog-entity.ts 的判据分叉（本仓库已经踩过一次：channel 组丢了标题）。
      sampleId: r['sample_id'] == null ? '' : String(r['sample_id']),
    }));
  }

  /** 工作记录左栏：实体分组总数（`hasNext` 与翻页用）。 */
  countEntityGroups(agentId: string, status?: string): number {
    const statusClause = status
      ? ` AND (CASE WHEN status IN ('bounced','dropped') THEN 'bounced' ELSE status END) = ?`
      : '';
    const params: (string | number)[] = [agentId];
    if (status) params.push(status);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM (
           SELECT 1 FROM mailbox_items
            WHERE agent_id = ? AND entity_id IS NOT NULL
              AND source_type <> 'heartbeat'
              AND NOT (entity_id = '' AND source_type = 'callback_result')${statusClause}
            GROUP BY entity_kind, entity_id)`,
      )
      .get(...params) as Record<string, unknown> | undefined;
    return Number(row?.['c'] ?? 0);
  }

  /**
   * 工作记录：按实体类别计数（左栏筛选片上的数字），SQL 层聚合。
   *
   * 工作记录**不收录**的两类遥测在 SQL 里就要排掉，否则「筛选片数字」与
   * 「列表内容」来自两个宇宙：`heartbeat` 是旧调度器节拍（全库 16 万+，不回答
   * 「这是哪件事」）；无归属的 `callback_result` 只说明命令跑完了。
   */
  countWorklogByEntityKind(agentId: string): Record<string, number> {
    const rows = this.db
      .prepare(
        `SELECT CASE WHEN entity_kind IS NULL OR entity_kind = '' THEN 'none' ELSE entity_kind END AS k,
                COUNT(*) AS c
           FROM mailbox_items
          WHERE agent_id = ?
            AND source_type <> 'heartbeat'
            AND NOT ((entity_kind IS NULL OR entity_kind = '') AND source_type = 'callback_result')
          GROUP BY k`,
      )
      .all(agentId) as Array<Record<string, unknown>>;
    const out: Record<string, number> = {};
    for (const r of rows) out[String(r['k'] ?? 'none')] = Number(r['c'] ?? 0);
    return out;
  }

  /** 工作记录：按状态计数（状态筛选片上的数字），原始 status 返回，归一在调用侧。 */
  countWorklogByStatus(agentId: string): Record<string, number> {
    const rows = this.db
      .prepare(
        `SELECT status AS s, COUNT(*) AS c
           FROM mailbox_items
          WHERE agent_id = ?
            AND source_type <> 'heartbeat'
            AND NOT ((entity_kind IS NULL OR entity_kind = '') AND source_type = 'callback_result')
          GROUP BY s`,
      )
      .all(agentId) as Array<Record<string, unknown>>;
    const out: Record<string, number> = {};
    for (const r of rows) out[String(r['s'] ?? '')] = Number(r['c'] ?? 0);
    return out;
  }

  /** 工作记录：尚未回填实体键的行（旧数据），读路径兼底用。 */
  getUnindexed(agentId: string, limit = 2000): MailboxItemRow[] {
    const rows = this.db.prepare(
      'SELECT * FROM mailbox_items WHERE agent_id = ? AND entity_id IS NULL ORDER BY queued_at DESC LIMIT ?',
    ).all(agentId, limit) as Array<Record<string, unknown>>;
    return rows.map(r => this.mapRow(r));
  }

  /**
   * C3：只读一行的当前状态（ghost 路径让矩阵裁决用）。
   *
   * 单独一条轻量查询：调用方（`AgentMailbox.drop` 对不在内存队列的 id）只需要
   * `from` 状态来判迁移合法性，拉整行（payload/envelope）是浪费，而且会把热路径
   * 变成“为了判一条规则读一整行”。归一与 `mapRow` 同源（`normalizeSignalStatus`）。
   */
  getStatus(id: string): string | undefined {
    const row = this.db.prepare('SELECT status FROM mailbox_items WHERE id = ?').get(id) as
      | { status: string }
      | undefined;
    return row ? normalizeSignalStatus(row.status) : undefined;
  }

  /**
   * 状态计数（读路径归一）。
   *
   * 为什么不能直接 `GROUP BY status` 返回原始列：C3 删掉 `dropped` 终态后，历史行
   * 仍是 `dropped`，而新行是 `bounced`。直接分组会让调用方（UI 状态筛选片）同时看到
   * 「dropped」与「bounced」两个键 —— 同一个事实两个名字，且旧键的计数会永远停在
   * 历史量级不再增长，读的人无法判断现在到底还有没有退信。
   *
   * 归一放在这里（而不是每个消费者各做一次）：拿到计数的地方就是聚合读者，
   * 与 `mapRow()` 对**单行**的归一构成同一策略的两个侧面。
   */
  getStatusCounts(agentId: string): Record<string, number> {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) as cnt FROM mailbox_items WHERE agent_id = ? GROUP BY status')
      .all(agentId) as Array<{ status: string; cnt: number }>;
    const counts: Record<string, number> = {};
    for (const r of rows) {
      const status = normalizeSignalStatus(r.status);
      counts[status] = (counts[status] ?? 0) + r.cnt;
    }
    return counts;
  }

  getSourceTypeCounts(agentId: string): Record<string, number> {
    const rows = this.db
      .prepare('SELECT source_type, COUNT(*) as cnt FROM mailbox_items WHERE agent_id = ? GROUP BY source_type')
      .all(agentId) as Array<{ source_type: string; cnt: number }>;
    const counts: Record<string, number> = {};
    for (const r of rows) counts[r.source_type] = r.cnt;
    return counts;
  }

  getHistory(agentId: string, opts?: { limit?: number; offset?: number; sourceTypes?: string[]; status?: string }): MailboxItemRow[] {
    const conditions = ['agent_id = ?'];
    const params: (string | number)[] = [agentId];
    if (opts?.sourceTypes && opts.sourceTypes.length > 0) {
      conditions.push(`source_type IN (${opts.sourceTypes.map(() => '?').join(',')})`);
      params.push(...opts.sourceTypes);
    }
    if (opts?.status) {
      // 读归一的第二个面：**筛选键也要归一**。
      //
      // 只归一 `mapRow()` 的返回值是不够的：行被 `status = ?` 过滤掉了就永远走不到
      // mapRow，调用方（UI 状态筛选片）会看到「按 bounced 筛为空」，而库里明明躺着
      // 一批历史 `dropped` 退信行。反过来，按旧名 `dropped` 筛也必须能命中当前
      // `bounced` 行 —— 两个名字指向同一个事实，筛选不能只在其中一个上生效。
      const wanted = normalizeSignalStatus(opts.status);
      if (wanted === 'bounced') {
        // 历史 `dropped` 与当前 `bounced` 都属于「这条信号没投进去」。
        conditions.push("status IN ('bounced', 'dropped')");
      } else {
        conditions.push('status = ?');
        params.push(wanted);
      }
    }
    const limit = opts?.limit ?? 50;
    const offset = opts?.offset ?? 0;
    params.push(limit, offset);
    return (this.db
      .prepare(`SELECT * FROM mailbox_items WHERE ${conditions.join(' AND ')} ORDER BY queued_at DESC LIMIT ? OFFSET ?`)
      .all(...params) as Record<string, unknown>[]).map(r => this.mapRow(r));
  }

  private mapRow(r: Record<string, unknown>): MailboxItemRow {
    return {
      id: r['id'] as string,
      agentId: r['agent_id'] as string,
      sourceType: r['source_type'] as string,
      priority: r['priority'] as number,
      /**
       * 第六刀 C3：**读路径唯一归一**。历史 `dropped` 行（真实库 ≥28,621 行、
       * 没有 `drop_reason`）只读保留，在这里映射为 `bounced`，**不 UPDATE 任何行**。
       * 归一放在 mapRow 而不是每个消费者：拿到 row 的地方就一定是读取方，
       * 让「同一状态两种写法」在持久层就消失。
       */
      status: normalizeSignalStatus(r['status'] as string),
      payload: fromJson<Record<string, unknown>>(r['payload'] as string) ?? {},
      metadata: fromJson<Record<string, unknown>>(r['metadata'] as string) ?? {},
      queuedAt: r['queued_at'] as string,
      startedAt: r['started_at'] as string | null,
      completedAt: r['completed_at'] as string | null,
      deferredUntil: r['deferred_until'] as string | null,
      mergedInto: r['merged_into'] as string | null,
      retryCount: (r['retry_count'] as number) ?? 0,
      claimedBy: (r['claimed_by'] as string | null) ?? null,
      leaseUntil: (r['lease_until'] as string | null) ?? null,
      dedupKey: (r['dedup_key'] as string | null) ?? null,
      envelope: (r['envelope'] as string | null) ?? null,
      messageId: (r['message_id'] as string | null) ?? null,
      signalClass: (r['signal_class'] as string | null) ?? null,
      intent: (r['intent'] as string | null) ?? null,
      workUnitRef: (r['work_unit_ref'] as string | null) ?? null,
      dropReason: (r['drop_reason'] as string | null) ?? null,
      bounceTarget: (r['bounce_target'] as string | null) ?? null,
    };
  }
}

export interface DecisionRow {
  id: string;
  agentId: string;
  decisionType: string;
  mailboxItemId: string;
  context: Record<string, unknown>;
  reasoning: string;
  outcome: string | null;
  /** ①-2：这条决定属于哪个工作单元。NULL = 加列之前的旧纪元。 */
  workUnitRef: string | null;
  /** 谁拍板的：model / heuristic / rule / user。NULL = 加列（2026-11-18）之前的旧纪元。 */
  source: string | null;
  /** 平台规则在同一让点推翻的前一个判断类型。 */
  overrode: string | null;
  createdAt: string;
}

export class SqliteDecisionRepo {
  constructor(private db: DatabaseSync) {}

  save(decision: {
    id: string;
    agentId: string;
    decisionType: string;
    mailboxItemId: string;
    context: Record<string, unknown>;
    reasoning: string;
    outcome?: string;
    workUnitRef?: string | null;
    source?: string;
    overrode?: string;
    createdAt: string;
  }): void {
    this.db
      .prepare(
        'INSERT INTO agent_decisions (id, agent_id, decision_type, mailbox_item_id, context, reasoning, outcome, work_unit_ref, source, overrode, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        decision.id, decision.agentId, decision.decisionType,
        decision.mailboxItemId, toJson(decision.context), decision.reasoning,
        decision.outcome ?? null, decision.workUnitRef ?? null,
        decision.source ?? null, decision.overrode ?? null, decision.createdAt,
      );
  }

  /**
   * 窗口内的决策计数（走 `created_at`；`[since, until)` 左闭右开）。
   *
   * `pick` 与 `mailbox_items` 行数不能互相校验，原因有两条、都必须报出来：
   *   1. `mailbox_items` 有保留期（终态行会被 `db-maintenance.ts` 清掉），本表不清；
   *   2. 同一条 item 可以因 requeue/preempt 被 **pick 多次**（`overrode` 记录被推翻的那次）。
   *     `countDistinctPickedItems` 就是为这条准备的：pick 次数 − 去重项数 = 重复 pick 数。
   *
   * `turnCount`（R13-T1）= 窗口的 canonical 回合数，与 `activityRepo.windowTotals().activities`
   * 同源（跑同一段 `WINDOW_TURN_COUNT_SQL`）—— **不是本表行数，也不是 pick 数**。
   */
  windowCounts(opts: { since: string; until: string }): {
    total: number;
    byType: Array<{ decisionType: string; n: number }>;
    /** `pick` 涉及的**去重** mailbox_item_id 数（0 表示没有 pick） */
    countDistinctPickedItems: number;
    bySource: Array<{ source: string; n: number }>;
    /** 窗口 canonical 回合数（`WINDOW_TURN_COUNT_SQL` 同源读口，≠ 本表行数 / pick 数） */
    turnCount: number;
  } {
    const byType = (
      this.db.prepare(
        `SELECT decision_type AS k, COUNT(*) AS n FROM agent_decisions
          WHERE created_at >= ? AND created_at < ?
          GROUP BY decision_type ORDER BY n DESC, k ASC`,
      ).all(opts.since, opts.until) as Record<string, unknown>[]
    ).map(r => ({ decisionType: String(r['k']), n: Number(r['n'] ?? 0) }));
    const total = byType.reduce((a, r) => a + r.n, 0);
    const countDistinctPickedItems = Number(
      (this.db.prepare(
        `SELECT COUNT(DISTINCT mailbox_item_id) AS n FROM agent_decisions
          WHERE decision_type = 'pick' AND created_at >= ? AND created_at < ?`,
      ).get(opts.since, opts.until) as Record<string, unknown> | undefined)?.['n'] ?? 0,
    );
    const bySource = (
      this.db.prepare(
        `SELECT COALESCE(source, '(unattributed)') AS k, COUNT(*) AS n FROM agent_decisions
          WHERE created_at >= ? AND created_at < ?
          GROUP BY k ORDER BY n DESC, k ASC`,
      ).all(opts.since, opts.until) as Record<string, unknown>[]
    ).map(r => ({ source: String(r['k']), n: Number(r['n'] ?? 0) }));
    return { total, byType, countDistinctPickedItems, bySource, turnCount: countWindowTurns(this.db, opts.since, opts.until) };
  }

  getByAgent(agentId: string, limit = 50, offset = 0): DecisionRow[] {
    return (this.db
      .prepare('SELECT * FROM agent_decisions WHERE agent_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?')
      .all(agentId, limit, offset) as Record<string, unknown>[]).map(r => this.mapRow(r));
  }

  getByMailboxItemId(mailboxItemId: string): DecisionRow[] {
    return (this.db
      .prepare('SELECT * FROM agent_decisions WHERE mailbox_item_id = ? ORDER BY created_at ASC')
      .all(mailboxItemId) as Record<string, unknown>[]).map(r => this.mapRow(r));
  }

  getByMailboxItemIds(ids: string[]): Map<string, DecisionRow[]> {
    const result = new Map<string, DecisionRow[]>();
    if (ids.length === 0) return result;
    const placeholders = ids.map(() => '?').join(',');
    const rows = (this.db
      .prepare(`SELECT * FROM agent_decisions WHERE mailbox_item_id IN (${placeholders}) ORDER BY created_at ASC`)
      .all(...ids) as Record<string, unknown>[]).map(r => this.mapRow(r));
    for (const row of rows) {
      const list = result.get(row.mailboxItemId);
      if (list) list.push(row);
      else result.set(row.mailboxItemId, [row]);
    }
    return result;
  }

  private mapRow(r: Record<string, unknown>): DecisionRow {
    return {
      id: r['id'] as string,
      agentId: r['agent_id'] as string,
      decisionType: r['decision_type'] as string,
      mailboxItemId: r['mailbox_item_id'] as string,
      context: fromJson<Record<string, unknown>>(r['context'] as string) ?? {},
      reasoning: r['reasoning'] as string,
      outcome: r['outcome'] as string | null,
      workUnitRef: (r['work_unit_ref'] as string | null) ?? null,
      source: (r['source'] as string | null) ?? null,
      overrode: (r['overrode'] as string | null) ?? null,
      createdAt: r['created_at'] as string,
    };
  }
}

// ─── User Notifications ──────────────────────────────────────────────────────

export interface NotificationRow {
  id: string;
  userId: string;
  type: string;
  title: string;
  body: string;
  priority: string;
  read: boolean;
  actionType: string;
  actionTarget: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export class SqliteNotificationRepo {
  constructor(private db: DatabaseSync) {}

  insert(n: NotificationRow): void {
    this.db.prepare(
      `INSERT INTO user_notifications (id, user_id, type, title, body, priority, read, action_type, action_target, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      n.id,
      n.userId,
      n.type,
      n.title,
      n.body,
      n.priority,
      n.read ? 1 : 0,
      n.actionType,
      n.actionTarget,
      n.metadata ? JSON.stringify(n.metadata) : null,
      n.createdAt,
    );
  }

  list(userId: string, opts?: { unreadOnly?: boolean; limit?: number; offset?: number; type?: string }): NotificationRow[] {
    const conditions = ['(user_id = ? OR user_id = ?)'];
    const params: SQLInputValue[] = [userId, 'all'];

    if (opts?.unreadOnly) {
      conditions.push('read = 0');
    }
    if (opts?.type) {
      conditions.push('type = ?');
      params.push(opts.type);
    }

    const limit = opts?.limit ?? 50;
    const offset = opts?.offset ?? 0;

    const sql = `SELECT * FROM user_notifications WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`;
    params.push(limit, offset);
    return (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map(r => this.mapRow(r));
  }

  count(userId: string, unreadOnly = false): number {
    const conditions = ['(user_id = ? OR user_id = ?)'];
    const params: SQLInputValue[] = [userId, 'all'];
    if (unreadOnly) conditions.push('read = 0');

    const row = this.db.prepare(
      `SELECT COUNT(*) as cnt FROM user_notifications WHERE ${conditions.join(' AND ')}`
    ).get(...params) as { cnt: number };
    return row.cnt;
  }

  markRead(id: string): boolean {
    const info = this.db.prepare('UPDATE user_notifications SET read = 1 WHERE id = ?').run(id);
    return info.changes > 0;
  }

  markAllRead(userId: string): number {
    const info = this.db.prepare(
      'UPDATE user_notifications SET read = 1 WHERE (user_id = ? OR user_id = ?) AND read = 0'
    ).run(userId, 'all');
    return Number(info.changes);
  }

  /**
   * Mark read every unread approval_request row that references this approval,
   * regardless of which user_id it was delivered to.
   *
   * Keying on metadata.approvalId is exact and unbounded. The previous approach
   * enumerated a GUESSED user list ('all' + org human users) and scanned at most
   * 200 rows per user, so rows delivered to a user_id outside that list (legacy
   * ids such as 'jason'/'owner', per-user targets) were never marked read: they
   * stayed "unread" forever, inflating the unread badge with rows the UI hides.
   */
  markReadByApprovalId(approvalId: string): number {
    const info = this.db.prepare(
      `UPDATE user_notifications
          SET read = 1
        WHERE read = 0
          AND type = 'approval_request'
          AND json_extract(metadata, '$.approvalId') = ?`
    ).run(approvalId);
    return Number(info.changes);
  }

  /**
   * Self-heal for rows made stale before the keyed update existed: an unread
   * approval_request whose approval is no longer pending (resolved / expired /
   * cancelled / missing) can never be acted on and must not count as unread.
   * Idempotent — safe to run once per boot.
   */
  reconcileResolvedApprovalNotifications(): number {
    const info = this.db.prepare(
      `UPDATE user_notifications
          SET read = 1
        WHERE read = 0
          AND type = 'approval_request'
          AND NOT EXISTS (
            SELECT 1 FROM approvals a
             WHERE a.id = json_extract(user_notifications.metadata, '$.approvalId')
               AND a.status = 'pending'
          )`
    ).run();
    return Number(info.changes);
  }

  /**
   * Migrate notifications with user_id = 'default' to the real owner userId.
   */
  migrateDefaultUserId(realOwnerId: string): number {
    if (realOwnerId === 'default') return 0;
    const result = this.db.prepare(
      "UPDATE user_notifications SET user_id = ? WHERE user_id = 'default'"
    ).run(realOwnerId);
    const count = Number(result.changes);
    if (count > 0) {
      log.info(`Migrated ${count} notifications from user_id='default' to ${realOwnerId}`);
    }
    return count;
  }

  private mapRow(r: Record<string, unknown>): NotificationRow {
    return {
      id: r['id'] as string,
      userId: r['user_id'] as string,
      type: r['type'] as string,
      title: r['title'] as string,
      body: r['body'] as string,
      priority: r['priority'] as string,
      read: !!(r['read'] as number),
      actionType: r['action_type'] as string,
      actionTarget: r['action_target'] as string | null,
      metadata: fromJson<Record<string, unknown>>(r['metadata'] as string),
      createdAt: r['created_at'] as string,
    };
  }
}

// ─── SQLite Approval Repo ────────────────────────────────────────────────────

export interface ApprovalRow {
  id: string;
  agentId: string;
  agentName: string;
  type: string;
  title: string;
  description: string;
  details: Record<string, unknown>;
  status: string;
  requestedAt: string;
  respondedAt?: string;
  respondedBy?: string;
  responseComment?: string;
  expiresAt?: string;
  options?: Array<{ id: string; label: string; description?: string }>;
  allowFreeform?: boolean;
  selectedOption?: string;
  questions?: UserInputQuestion[];
  answers?: UserInputAnswer[];
  approverUserIds?: string[];
  targetUserId?: string;
  appliedAt?: string;
  appliedIntent?: string;
}

export class SqliteApprovalRepo {
  constructor(private db: DatabaseSync) {}

  upsert(a: ApprovalRow): void {
    this.db.prepare(
      `INSERT INTO approvals (id, agent_id, agent_name, type, title, description, details, status, requested_at, responded_at, responded_by, response_comment, expires_at, options, allow_freeform, selected_option, approver_user_ids, target_user_id, questions, answers, applied_at, applied_intent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         responded_at = excluded.responded_at,
         responded_by = excluded.responded_by,
         response_comment = excluded.response_comment,
         selected_option = excluded.selected_option,
         answers = excluded.answers,
         applied_at = excluded.applied_at,
         applied_intent = excluded.applied_intent`
    ).run(
      a.id,
      a.agentId,
      a.agentName,
      a.type,
      a.title,
      a.description,
      JSON.stringify(a.details),
      a.status,
      a.requestedAt,
      a.respondedAt ?? null,
      a.respondedBy ?? null,
      a.responseComment ?? null,
      a.expiresAt ?? null,
      a.options ? JSON.stringify(a.options) : null,
      a.allowFreeform ? 1 : 0,
      a.selectedOption ?? null,
      a.approverUserIds?.length ? JSON.stringify(a.approverUserIds) : null,
      a.targetUserId ?? null,
      a.questions?.length ? JSON.stringify(a.questions) : null,
      a.answers?.length ? JSON.stringify(a.answers) : null,
      a.appliedAt ?? null,
      a.appliedIntent ?? null,
    );
  }

  list(opts?: { status?: string; limit?: number; offset?: number }): ApprovalRow[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (opts?.status) {
      conditions.push('status = ?');
      params.push(opts.status);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    // Time order is mandatory: callers page this list, and the in-memory map's
    // insertion order (restore snapshot first) is NOT time order.
    // No implicit LIMIT: a silent cap is exactly how 2300+ approvals became
    // unreachable. Callers that want a bound pass one (restore cap).
    let sql = `SELECT * FROM approvals ${where} ORDER BY requested_at DESC`;
    if (opts?.limit !== undefined) {
      sql += ' LIMIT ? OFFSET ?';
      params.push(opts.limit, opts.offset ?? 0);
    }
    return (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map(r => this.mapRow(r));
  }

  count(status?: string): number {
    const row = status
      ? this.db.prepare('SELECT COUNT(*) AS c FROM approvals WHERE status = ?').get(status) as { c: number } | undefined
      : this.db.prepare('SELECT COUNT(*) AS c FROM approvals').get() as { c: number } | undefined;
    return row?.c ?? 0;
  }

  get(id: string): ApprovalRow | undefined {
    const r = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.mapRow(r) : undefined;
  }

  private mapRow(r: Record<string, unknown>): ApprovalRow {
    return {
      id: r['id'] as string,
      agentId: r['agent_id'] as string,
      agentName: r['agent_name'] as string,
      type: r['type'] as string,
      title: r['title'] as string,
      description: r['description'] as string,
      details: fromJson<Record<string, unknown>>(r['details'] as string) ?? {},
      status: r['status'] as string,
      requestedAt: r['requested_at'] as string,
      respondedAt: r['responded_at'] as string | undefined,
      respondedBy: r['responded_by'] as string | undefined,
      responseComment: r['response_comment'] as string | undefined,
      expiresAt: r['expires_at'] as string | undefined,
      options: fromJson<Array<{ id: string; label: string; description?: string }>>(r['options'] as string) ?? undefined,
      allowFreeform: !!(r['allow_freeform'] as number),
      selectedOption: r['selected_option'] as string | undefined,
      questions: fromJson<UserInputQuestion[]>(r['questions'] as string) ?? undefined,
      answers: fromJson<UserInputAnswer[]>(r['answers'] as string) ?? undefined,
      approverUserIds: arrayFromJson(r['approver_user_ids'] as string),
      targetUserId: (r['target_user_id'] as string) ?? undefined,
      appliedAt: (r['applied_at'] as string) ?? undefined,
      appliedIntent: (r['applied_intent'] as string) ?? undefined,
    };
  }

  /**
   * Migrate approvals with target_user_id = 'default' to real owner ID.
   */
  migrateDefaultTargetUserId(realOwnerId: string): number {
    if (realOwnerId === 'default') return 0;
    const result = this.db.prepare(
      "UPDATE approvals SET target_user_id = ? WHERE target_user_id = 'default'"
    ).run(realOwnerId);
    const count = Number(result.changes);
    if (count > 0) {
      log.info(`Migrated ${count} approvals from target_user_id='default' to ${realOwnerId}`);
    }
    return count;
  }
}

// ─── Group Chat Repo ──────────────────────────────────────────────────────────

import type { AddressBindingRow, GroupChat, GroupChatMember, GroupChatMemberRole, IntegrationRow, PlatformInstanceRow, ChannelBindingRow, ChannelBindingScope } from './types.ts';

/** `group_chat_members.role` 的合法闭集（写入侧由类型表达，这里是读取侧的唯一校验表）。 */
const MEMBER_ROLES = ['owner', 'member', 'guest'] as const satisfies readonly GroupChatMemberRole[];

/**
 * 从库里读出 `role` 的**唯一**归一化点 —— 全部读口（getMembers / listMembers /
 * getMemberRoleByChannel / setMemberRole 的 owner 判定）都走这里，不各自写一份映射。
 *
 * 闭集之外的值 = 脏数据（迁移后不应存在）。**fail-closed 为 `'guest'` 并留证**：
 * 未知角色不得被当成正式成员（否则会把“不可被 @”的人静默放进来）；也不 throw
 * （不能把人类的一条群消息打成 500）。
 */
function storedRole(raw: unknown, where: string): GroupChatMemberRole {
  if (typeof raw === 'string' && (MEMBER_ROLES as readonly string[]).includes(raw)) {
    return raw as GroupChatMemberRole;
  }
  log.warn(`group_chat_members.role 非法值 ${JSON.stringify(raw)} @ ${where} ⇒ 降级为 'guest'（fail-closed）`);
  return 'guest';
}

export class SqliteGroupChatRepo {
  constructor(private db: DatabaseSync) {}

  create(data: {
    orgId: string;
    name: string;
    creatorId: string;
    creatorName: string;
    members: Array<{ id: string; type: 'human' | 'agent'; name: string }>;
    channelKey?: string;
    /** 指定的频道 owner（可选）。缺省 = 无 owner（不猜、不兜底成全员）。 */
    ownerId?: string;
  }): GroupChat & { members: GroupChatMember[] } {
    const id = generateId('gc');
    const channelKey = data.channelKey ?? `group:custom:${id}`;
    const ts = now();
    this.db
      .prepare(
        'INSERT INTO group_chats (id, org_id, name, channel_key, creator_id, creator_name, created_at) VALUES (?,?,?,?,?,?,?)'
      )
      .run(id, data.orgId, data.name, channelKey, data.creatorId, data.creatorName, ts);

    // 为何 `create()` 不传 role、不返回 inserted（已裁定：保持不动，非漏改）：
    //   1. 全新群的成员行 `role` 恒为 DEFAULT `'member'`，语义正确 —— 建群时的 `members` 本就是普通成员，
    //      owner 由紧随其后的 `UPDATE … role='owner'` 提升；缺省落值的安全性由写者枚举证明。
    //   2. guest **不得**随建群进入（D3：guest 只能靠显式邀请 ⇒ `addMember(role='guest')` / `setMemberRole`）；
    //      给 `create()` 加 role 参数 = 给「入群」开第二个入口，与「显式邀请」直接冲突。
    //   3. `inserted` 在 create 里无消费方（返回群对象，不逐成员）；同一 payload 内重复 id 被去重是良性幂等。
    const insertMember = this.db.prepare(
      'INSERT OR IGNORE INTO group_chat_members (group_chat_id, member_id, member_type, member_name, added_at) VALUES (?,?,?,?,?)'
    );
    let ownerId: string | null = null;
    for (const m of data.members) {
      insertMember.run(id, m.id, m.type, m.name, ts);
      if (data.ownerId && m.id === data.ownerId) ownerId = m.id;
    }
    // owner 必须是成员：ignored / 不存在的 id 不会被写成 owner（否则数据上会留下幽灵 owner）。
    if (ownerId) this.db.prepare("UPDATE group_chat_members SET role = 'owner' WHERE group_chat_id = ? AND member_id = ? AND member_type = 'agent'").run(id, ownerId);

    return {
      id, orgId: data.orgId, name: data.name, channelKey, creatorId: data.creatorId,
      creatorName: data.creatorName, createdAt: new Date(ts), members: this.getMembers(id),
    };
  }

  list(orgId: string): Array<GroupChat & { memberCount: number }> {
    const rows = this.db.prepare(
      `SELECT g.*, (SELECT COUNT(*) FROM group_chat_members WHERE group_chat_id = g.id) AS member_count
       FROM group_chats g WHERE g.org_id = ? ORDER BY g.created_at DESC`
    ).all(orgId) as Record<string, unknown>[];
    return rows.map(r => ({
      ...this.mapRow(r),
      memberCount: r['member_count'] as number,
    }));
  }

  listByMember(orgId: string, memberId: string): Array<GroupChat & { memberCount: number }> {
    const rows = this.db.prepare(
      `SELECT g.*, (SELECT COUNT(*) FROM group_chat_members WHERE group_chat_id = g.id) AS member_count
       FROM group_chats g
       INNER JOIN group_chat_members m ON m.group_chat_id = g.id
       WHERE g.org_id = ? AND m.member_id = ?
       ORDER BY g.created_at DESC`
    ).all(orgId, memberId) as Record<string, unknown>[];
    return rows.map(r => ({
      ...this.mapRow(r),
      memberCount: r['member_count'] as number,
    }));
  }

  getById(id: string): (GroupChat & { members: GroupChatMember[] }) | undefined {
    const r = this.db.prepare('SELECT * FROM group_chats WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    const members = this.getMembers(id);
    return { ...this.mapRow(r), members };
  }

  getByChannelKey(channelKey: string): (GroupChat & { members: GroupChatMember[] }) | undefined {
    const r = this.db.prepare('SELECT * FROM group_chats WHERE channel_key = ?').get(channelKey) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    const gc = this.mapRow(r);
    return { ...gc, members: this.getMembers(gc.id) };
  }

  getMembers(groupChatId: string): GroupChatMember[] {
    const rows = this.db.prepare('SELECT * FROM group_chat_members WHERE group_chat_id = ?').all(groupChatId) as Record<string, unknown>[];
    return rows.map(r => ({
      groupChatId: r['group_chat_id'] as string,
      memberId: r['member_id'] as string,
      memberType: r['member_type'] as 'human' | 'agent',
      memberName: r['member_name'] as string,
      role: storedRole(r['role'], `getMembers(${groupChatId})`),
      addedAt: toDate(r['added_at'] as string)!,
    }));
  }

  // ─── D4 · 频道 owner：唯一的写入与读取入口 ────────────────────────────────
  //
  // 「谁该回」的数据答案只有两处来源，不允许第三种：
  //   1. 自建群（group:custom:<id>）→ 本表 role='owner' 的成员；
  //   2. 团队群（group:<teamId>）  → team.manager_id（不落这张表，一个事实一个写者）。
  //
  // setOwner 只写 `role` 这一列，且在一个事务里先降级旧 owner 再升级新 owner ——
  // 任何时刻这张表里「一个群最多一个 owner」，不会出现两个都该回的中间态。

  /** 该群当前 owner 的 memberId；没有 owner 返回 null（不猜、不兜底成全员）。 */
  getOwner(groupChatId: string): string | null {
    const row = this.db
      .prepare("SELECT member_id FROM group_chat_members WHERE group_chat_id = ? AND role = 'owner' AND member_type = 'agent' LIMIT 1")
      .get(groupChatId) as { member_id: string } | undefined;
    return row?.member_id ?? null;
  }

  getOwnerByChannelKey(channelKey: string): string | null {
    const gc = this.db.prepare('SELECT id FROM group_chats WHERE channel_key = ?').get(channelKey) as { id: string } | undefined;
    return gc ? this.getOwner(gc.id) : null;
  }

  /**
   * 设定该群的唯一 owner。
   *
   * 只写 `group_chat_members.role` 一列。返回 `false` = 目标不是该群的 agent 成员
   * （调用方必须当成 400，不能静默成功）—— 库不留下指不到人的 owner。
   *
   * **校验在写入之前**：先降级旧 owner 再发现目标非法，会让一个群凭空失去负责人，
   * 而调用方只看到一个 false（本卡的测试当场抓到过这个写法）。
   */
  setOwner(groupChatId: string, memberId: string): boolean {
    return runInTransaction(this.db, () => {
      const target = this.db
        .prepare('SELECT member_type FROM group_chat_members WHERE group_chat_id = ? AND member_id = ?')
        .get(groupChatId, memberId) as { member_type: string } | undefined;
      if (!target || target.member_type !== 'agent') return false; // 只有 agent 才欠回合
      // 白名单：只降级『当前 owner』。写成 `role <> 'member'` 会把 guest 一并升成 member ——
      // 一次换 owner 就把该群所有访客提权成正式成员，且无声。
      this.db
        .prepare("UPDATE group_chat_members SET role = 'member' WHERE group_chat_id = ? AND role = 'owner'")
        .run(groupChatId);
      this.db
        .prepare("UPDATE group_chat_members SET role = 'owner' WHERE group_chat_id = ? AND member_id = ?")
        .run(groupChatId, memberId);
      return true;
    });
  }

  /** 清空该群的 owner（回到「没人兜底」）。同样只写 `role` 一列。 */
  clearOwner(groupChatId: string): void {
    // 同 setOwner：只动 `role = 'owner'` 的行，guest 不被顺带提权。
    this.db
      .prepare("UPDATE group_chat_members SET role = 'member' WHERE group_chat_id = ? AND role = 'owner'")
      .run(groupChatId);
  }

  getAgentMemberIds(channelKey: string): string[] {
    const gc = this.db.prepare('SELECT id FROM group_chats WHERE channel_key = ?').get(channelKey) as { id: string } | undefined;
    if (!gc) return [];
    const rows = this.db.prepare(
      "SELECT member_id FROM group_chat_members WHERE group_chat_id = ? AND member_type = 'agent'"
    ).all(gc.id) as Array<{ member_id: string }>;
    return rows.map(r => r.member_id);
  }

  getHumanMemberIds(channelKey: string): string[] {
    const gc = this.db.prepare('SELECT id FROM group_chats WHERE channel_key = ?').get(channelKey) as { id: string } | undefined;
    if (!gc) return [];
    const rows = this.db.prepare(
      "SELECT member_id FROM group_chat_members WHERE group_chat_id = ? AND member_type = 'human'"
    ).all(gc.id) as Array<{ member_id: string }>;
    return rows.map(r => r.member_id);
  }

  /**
   * 加成员。`role` 省略 ⇒ `'member'`（正式成员）。外部人入频道时**显式传 `'guest'`**，
   * guest 语义（不可被 @ / 不可进团队频道）由该列承载，不靠身份字段分支。
   */
  addMember(
    groupChatId: string,
    memberId: string,
    memberType: 'human' | 'agent',
    memberName: string,
    role: Exclude<GroupChatMemberRole, 'owner'> = 'member',
  ): boolean {
    // 三个写者分工（一个事实一个写者）：
    //   addMember     —— 只插入新行（member | guest）；**已存在**成员是 no-op，
    //                    故必须回传 `inserted`，否则调用方以为改了角色（传输层说谎）。
    //   setMemberRole —— member ↔ guest 的显式邀约，遇 owner 行返回 false。
    //   setOwner / clearOwner —— 只动 owner 行。
    // `owner` 由类型挡在门外：owner 只能走 setOwner（它带「先降级再升级」的单 owner 事务不变量）。
    //
    // 为何不用 `INSERT OR IGNORE`：OR IGNORE 吞掉**所有**约束冲突，`inserted:false` 会变成三义
    // （已存在 / CHECK 拒绝 / NOT NULL 拒绝）。改成显式冲突目标 `ON CONFLICT(group_chat_id, member_id)`
    // 后，false 只意味「已存在」，CHECK / NOT NULL 违反会真的报错（第 3 个 member_type 上线而
    // 旧库 CHECK 未同步时，不会再静默读作「已经是成员了」）。
    const res = this.db.prepare(
      'INSERT INTO group_chat_members (group_chat_id, member_id, member_type, member_name, role, added_at) VALUES (?,?,?,?,?,?) ON CONFLICT(group_chat_id, member_id) DO NOTHING'
    ).run(groupChatId, memberId, memberType, memberName, role, now());
    return Number(res.changes) > 0;
  }

  /**
   * 显式改角色（guest ↔ member）—— 外部人变正式成员只能走这条显式邀请，不靠身份字段。
   * 返回 `false` = 目标不是该群成员（调用方必须当成 400，不能静默成功）。
   * owner 的升降仍归 `setOwner`/`clearOwner`（同一个 `role` 列，写者都在本 repo 内）。
   */
  setMemberRole(groupChatId: string, memberId: string, role: 'guest' | 'member'): boolean {
    const target = this.db
      .prepare('SELECT role FROM group_chat_members WHERE group_chat_id = ? AND member_id = ?')
      .get(groupChatId, memberId) as { role: string } | undefined;
    if (!target) return false;
    // owner 的升降归 setOwner/clearOwner；这里**返回 false**，不「假装成功但没写」。
    if (storedRole(target.role, `setMemberRole(${groupChatId})`) === 'owner') return false;
    this.db
      .prepare("UPDATE group_chat_members SET role = ? WHERE group_chat_id = ? AND member_id = ? AND role <> 'owner'")
      .run(role, groupChatId, memberId);
    return true;
  }

  /** 读单个成员在该频道里的角色。`null` = 不是该频道成员（@ 解析/投递判定的唯一读口）。 */
  getMemberRoleByChannel(channelKey: string, memberId: string): GroupChatMemberRole | null {
    const row = this.db
      .prepare(
        `SELECT m.role FROM group_chat_members m
         INNER JOIN group_chats g ON g.id = m.group_chat_id
         WHERE g.channel_key = ? AND m.member_id = ? LIMIT 1`
      )
      .get(channelKey, memberId) as { role: string } | undefined;
    if (!row) return null;
    return storedRole(row.role, `getMemberRoleByChannel(${channelKey})`);
  }

  /**
   * 列频道成员花名册（含 `role`）—— @ 解析按「名字→id + 结构角色」一次取齐，
   * 不再用 `memberType` 反推权限。`channelKey` 不存在 ⇒ 空数组。
   */
  listMembers(channelKey: string): Array<{ memberId: string; memberType: 'human' | 'agent'; memberName: string; role: GroupChatMemberRole }> {
    const gc = this.db.prepare('SELECT id FROM group_chats WHERE channel_key = ?').get(channelKey) as { id: string } | undefined;
    if (!gc) return [];
    const rows = this.db
      // 复用 `getMembers` 的映射，不复制第二份（两份映射迟早漂移）；`role` 归一化只走 `storedRole`。
      return this.getMembers(gc.id).map(m => ({
        memberId: m.memberId,
        memberType: m.memberType,
        memberName: m.memberName,
        role: m.role,
      }));
  }

  removeMember(groupChatId: string, memberId: string): void {
    this.db.prepare('DELETE FROM group_chat_members WHERE group_chat_id = ? AND member_id = ?').run(groupChatId, memberId);
  }

  updateName(id: string, name: string): void {
    this.db.prepare('UPDATE group_chats SET name = ? WHERE id = ?').run(name, id);
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM group_chats WHERE id = ?').run(id);
  }

  private mapRow(r: Record<string, unknown>): GroupChat {
    return {
      id: r['id'] as string,
      orgId: r['org_id'] as string,
      name: r['name'] as string,
      channelKey: r['channel_key'] as string,
      creatorId: r['creator_id'] as string,
      creatorName: r['creator_name'] as string,
      createdAt: toDate(r['created_at'] as string)!,
    };
  }
}

// ─── Status Transition Repo ──────────────────────────────────────────────────

export interface StatusTransitionRow {
  id: number;
  entityType: string;
  entityId: string;
  fromStatus: string;
  toStatus: string;
  changedById: string | null;
  changedByType: string;
  changedByName: string | null;
  reason: string | null;
  blockedReason: string | null;
  createdAt: string;
}

export class SqliteStatusTransitionRepo {
  constructor(private db: DatabaseSync) {}

  record(data: {
    /** C7-A：`work_unit`；C3：`signal`；C10-A：`address`（地址签发/撤销生命周期）。 */
    entityType: 'task' | 'requirement' | 'signal' | 'work_unit' | 'address';
    entityId: string;
    fromStatus: string;
    toStatus: string;
    changedById?: string | null;
    changedByType: 'human' | 'agent' | 'system';
    changedByName?: string | null;
    reason?: string | null;
    blockedReason?: string | null;
  }): void {
    this.db.prepare(
      `INSERT INTO status_transitions (entity_type, entity_id, from_status, to_status, changed_by_id, changed_by_type, changed_by_name, reason, blocked_reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      data.entityType,
      data.entityId,
      data.fromStatus,
      data.toStatus,
      data.changedById ?? null,
      data.changedByType,
      data.changedByName ?? null,
      data.reason ?? null,
      data.blockedReason ?? null,
      now(),
    );
  }

  getByEntity(
    entityType: 'task' | 'requirement' | 'signal' | 'work_unit' | 'address',
    entityId: string,
    limit = 50,
  ): StatusTransitionRow[] {
    return this.db.prepare(
      `SELECT id,
              entity_type  AS entityType,
              entity_id    AS entityId,
              from_status  AS fromStatus,
              to_status    AS toStatus,
              changed_by_id   AS changedById,
              changed_by_type AS changedByType,
              changed_by_name AS changedByName,
              reason,
              blocked_reason AS blockedReason,
              created_at   AS createdAt
       FROM status_transitions
       WHERE entity_type = ? AND entity_id = ?
       ORDER BY created_at ASC, id ASC LIMIT ?`
    ).all(entityType, entityId, limit) as unknown as StatusTransitionRow[];
  }
}

// ─── 第七刀 C7-A：WorkUnit（唯一写者）────────────────────────────────────────

/** `ensure()` 的入参：调用方只交出它真正知道的事，其余留空。 */
export interface WorkUnitSeed {
  ref: string;
  agentId: string;
  status?: WorkUnitStatus;
  parentId?: string | null;
  addressRef?: string | null;
  taskId?: string | null;
  model?: string | null;
  budget?: number | null;
  contextRef?: string | null;
  claimedBy?: string | null;
  leaseUntil?: string | null;
}

export interface WorkUnitTransitionOptions {
  changedById?: string | null;
  changedByType?: 'human' | 'agent' | 'system';
  changedByName?: string | null;
  reason?: string | null;
  claimedBy?: string | null;
  leaseUntil?: string | null;
  stopReason?: string | null;
  resultRef?: string | null;
}

export interface WorkUnitEnsureResult {
  row: WorkUnitRecord;
  /** `true` = 本次调用真的插入了行；`false` = 命中既有 ref（幂等）。 */
  created: boolean;
}

/**
 * WorkUnit 的**唯一 SQL 写者**。
 *
 * 「唯一」是被 `scripts/architecture-guard.mjs` 的 `work-unit-single-writer`
 * 契约强制的：`INSERT INTO work_units` / `UPDATE work_units` 只允许出现在本文件，
 * 且只允许由 `WorkUnitService` 调用（契约同时检查 service 是唯一调用方）。
 *
 * 为什么不把矩阵判定也写在这里：矩阵属于**概念**（`@markus/shared/work-unit`），
 * SQL 属于**存储**。两者分开，测试才能不起库直接断言矩阵，而库里只有一处兜底断言。
 */
export class SqliteWorkUnitRepo {
  /** 迁移记录的唯一执行点：把状态迁移写成 `status_transitions` 行。 */
  private readonly transitions: SqliteStatusTransitionRepo;

  constructor(private db: DatabaseSync) {
    this.transitions = new SqliteStatusTransitionRepo(db);
  }

  /**
   * 幂等建（或取回）一个 WorkUnit。
   *
   * **并发同一 ref 必须恰好一行** —— 由 `uq_work_units_ref` 兜底，不靠调用方自觉：
   * `ON CONFLICT(ref) DO NOTHING` 让「谁先到」由数据库裁决，随后按 ref 读回唯一那一行。
   * 先查后插（check-then-insert）在并发下不成立，两个 worker 都会看到「不存在」。
   */
  ensure(seed: WorkUnitSeed): WorkUnitEnsureResult {
    const status = seed.status ?? 'running';
    const res = this.db
      .prepare(
        `INSERT INTO work_units
           (id, parent_id, ref, agent_id, address_ref, task_id, model, status, budget, used,
            claimed_by, lease_until, context_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
         ON CONFLICT(ref) DO NOTHING`,
      )
      .run(
        `wu_${randomUUID()}`,
        seed.parentId ?? null,
        seed.ref,
        seed.agentId,
        seed.addressRef ?? null,
        seed.taskId ?? null,
        seed.model ?? null,
        status,
        seed.budget ?? null,
        seed.claimedBy ?? null,
        seed.leaseUntil ?? null,
        seed.contextRef ?? null,
      );
    const created = ((res as { changes?: number }).changes ?? 0) === 1;
    const row = this.getByRef(seed.ref);
    if (!row) {
      // 走到这里说明「插入没成功、读也读不到」——只可能是 ref 被并发删除了。
      // 宁可让调用方看到失败（上层会记结构化 warn），也不返回一个假对象。
      throw new Error(`WorkUnit ensure failed: ref "${seed.ref}" not found after insert`);
    }
    return { row, created };
  }

  /**
   * C8 收口纠偏：`status='running'` 但**触发它的 mailbox 行已终态**的 WU，就地收口。
   *
   * 为什么需要：收口（running → idle）在 task 链路根本没有写者，chat 链路又会因
   * round 漂移而收错行。结果是 `running` 里积满已结束的回合（真机实测 15 条），
   * 任何「在跑」的读面都会把它当成真的。
   *
   * 判据只用已有事实：WU 的 ref 已经写在 mailbox 行上（C6/C7），而那一行是否终态
   * 是可查的。不靠时间、不靠推断。
   */
  reconcileRunningAgainstTerminalMailbox(): number {
    // 规则一：触发行已终态 → 这条活已经结束。
    const settledByTerminal = this.db
      .prepare(
        `UPDATE work_units SET status='idle', stop_reason='reconciled_terminal_mailbox'
          WHERE status='running' AND ref IN (
            SELECT work_unit_ref FROM mailbox_items
             WHERE work_unit_ref IS NOT NULL
               AND status IN ('completed','bounced','catch_all','merged'))`,
      )
      .run();
    // 规则二（孤儿）：`session:` 回合的 WU 没有任何 mailbox 行引用它 ——
    // 自 C8 起 ref 是**入队参数**，活着的回合必然被引用；没被引用 = 链接从未落上，
    // 这一行不可能是在跑（真机实测 4 条，均为旧构建遗留）。
    const settledOrphan = this.db
      .prepare(
        `UPDATE work_units SET status='idle', stop_reason='reconciled_orphan_turn'
          WHERE status='running' AND ref LIKE 'session:%'
            AND ref NOT IN (SELECT work_unit_ref FROM mailbox_items WHERE work_unit_ref IS NOT NULL)`,
      )
      .run();
    const a = (settledByTerminal as { changes?: number }).changes ?? 0;
    const b = (settledOrphan as { changes?: number }).changes ?? 0;
    // 规则三（子存活 ⊂ 父存活）：子 WU 跑在父回合里（`spawn_subagent` 被 await），
    // 父不在 running 时子不可能在跑。
    //
    // 为什么必须有：规则二只覆盖 `session:%`，而委派子 WU 的 ref 是
    // `delegation:…`。进程被杀 / 回合异常结束时子 WU 的 `settle()` 永不执行，
    // 那一行就永远是 `running`（真机 2026-11-17 实测：父 `session:…:r127` 已 idle，
    // 子 `delegation:…r127#sub_…` 仍 running）。
    const settledByParent = this.db
      .prepare(
        `UPDATE work_units SET status='idle', stop_reason='reconciled_parent_not_running'
          WHERE status='running' AND parent_id IS NOT NULL
            AND parent_id IN (SELECT id FROM work_units WHERE status <> 'running')`,
      )
      .run();
    const c = (settledByParent as { changes?: number }).changes ?? 0;
    return a + b + c;
  }

  getByRef(ref: string): WorkUnitRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, parent_id AS parentId, ref, agent_id AS agentId, address_ref AS addressRef,
                task_id AS taskId, model, status, budget, used, claimed_by AS claimedBy,
                lease_until AS leaseUntil, stop_reason AS stopReason, result_ref AS resultRef,
                context_ref AS contextRef, archived_at AS archivedAt
           FROM work_units WHERE ref = ?`,
      )
      .get(ref) as WorkUnitRecord | undefined;
    return row;
  }

  /**
   * 状态迁移 —— 矩阵的**唯一执行点**。
   *
   * 三道闸，缺一不可：
   *   1. 矩阵判定（`assertWorkUnitTransition`）：非法迁移抛结构化错误；
   *   2. 乐观并发（`WHERE id = ? AND status = ?`）：读到 running 却被别人先改成
   *      terminated 时，`changes === 0` → 抛错，而不是把终态覆盖回 running；
   *   3. 迁移行（`status_transitions`，`entity_type='work_unit'`）：每次迁移都留痕，
   *      否则「它什么时候停的」只能靠猜。
   */
  transition(ref: string, to: WorkUnitStatus, opts?: WorkUnitTransitionOptions): WorkUnitRecord {
    const current = this.getByRef(ref);
    if (!current) throw new Error(`WorkUnit transition failed: ref "${ref}" not found`);
    assertWorkUnitTransition(current.status, to, ref);

    const sets: string[] = ['status = ?'];
    const params: SqlParams = [to];
    if (opts?.claimedBy !== undefined) {
      sets.push('claimed_by = ?');
      params.push(opts.claimedBy);
    }
    if (opts?.leaseUntil !== undefined) {
      sets.push('lease_until = ?');
      params.push(opts.leaseUntil);
    }
    if (opts?.stopReason !== undefined) {
      sets.push('stop_reason = ?');
      params.push(opts.stopReason);
    }
    if (opts?.resultRef !== undefined) {
      sets.push('result_ref = ?');
      params.push(opts.resultRef);
    }
    if (to === 'archived') {
      sets.push('archived_at = ?');
      params.push(now());
    }
    params.push(current.id, current.status);

    const res = this.db
      .prepare(`UPDATE work_units SET ${sets.join(', ')} WHERE id = ? AND status = ?`)
      .run(...params);
    if (((res as { changes?: number }).changes ?? 0) !== 1) {
      throw new Error(
        `WorkUnit transition failed: ref "${ref}" changed concurrently ` +
          `(expected status "${current.status}")`,
      );
    }

    this.transitions.record({
      entityType: 'work_unit',
      entityId: current.id,
      fromStatus: current.status,
      toStatus: to,
      changedById: opts?.changedById ?? null,
      changedByType: opts?.changedByType ?? 'system',
      changedByName: opts?.changedByName ?? null,
      reason: opts?.reason ?? null,
    });

    const updated = this.getByRef(ref);
    if (!updated) throw new Error(`WorkUnit transition failed: ref "${ref}" vanished`);
    return updated;
  }

  /**
   * C7-B —— 迭代记账：`used` 是**唯一口径**（iteration 次数）。
   *
   * 只做加法（`used = used + ?`），不做覆盖：覆盖在并发下会丢读数，而记账丢读数
   * 是不可察觉的错误 —— 台账看起来对，实际少记。
   */
  addUsage(ref: string, used: number): void {
    if (!Number.isFinite(used) || used <= 0) return;
    this.db
      .prepare('UPDATE work_units SET used = used + ? WHERE ref = ?')
      .run(Math.floor(used), ref);
  }

  /**
   * C7-B —— 后补 `context_ref`（只填空值）。
   *
   * `WHERE context_ref IS NULL` 不是防御性代码，是语义：一旦允许覆盖，
   * "这一轮跑在哪个会话"就有了第二个写者，锁键来源随即不可信。
   * 返回是否真的写入了（0 行 = 已有值或行不存在）。
   */
  adoptContextRef(ref: string, contextRef: string): boolean {
    const res = this.db
      .prepare('UPDATE work_units SET context_ref = ? WHERE ref = ? AND context_ref IS NULL')
      .run(contextRef, ref);
    return ((res as { changes?: number }).changes ?? 0) === 1;
  }

  /**
   * 自省读面：「我这个 agent 现在有哪些 WU」。
   *
   * 只读 `work_units`，**不碰 payload、不读会话文本** —— 结构问题必须由结构回答
   * （需求 §10.1 缺口 A：今天的答案是从文本注入块现算的，会漂移）。
   */
  listByAgent(
    agentId: string,
    opts?: { statuses?: WorkUnitStatus[]; includeArchived?: boolean; limit?: number },
  ): WorkUnitRecord[] {
    const limit = opts?.limit ?? 50;
    const statuses = opts?.statuses?.length
      ? opts.statuses
      : opts?.includeArchived
        ? null
        : ['running', 'idle', 'paused_budget', 'terminated'] as WorkUnitStatus[];
    if (statuses) {
      const placeholders = statuses.map(() => '?').join(', ');
      return this.db
        .prepare(
          `SELECT id, parent_id AS parentId, ref, agent_id AS agentId, address_ref AS addressRef,
                  task_id AS taskId, model, status, budget, used, claimed_by AS claimedBy,
                  lease_until AS leaseUntil, stop_reason AS stopReason, result_ref AS resultRef,
                  context_ref AS contextRef, archived_at AS archivedAt
             FROM work_units WHERE agent_id = ? AND status IN (${placeholders})
             ORDER BY rowid ASC LIMIT ?`,
        )
        .all(agentId, ...statuses, limit) as unknown as WorkUnitRecord[];
    }
    return this.db
      .prepare(
        `SELECT id, parent_id AS parentId, ref, agent_id AS agentId, address_ref AS addressRef,
                task_id AS taskId, model, status, budget, used, claimed_by AS claimedBy,
                lease_until AS leaseUntil, stop_reason AS stopReason, result_ref AS resultRef,
                context_ref AS contextRef, archived_at AS archivedAt
           FROM work_units WHERE agent_id = ? ORDER BY rowid ASC LIMIT ?`,
      )
      .all(agentId, limit) as unknown as WorkUnitRecord[];
  }

  /** 子 WU（C7-B 才产生；本卡读面先就位，读空集是诚实答案）。 */
  listChildren(parentId: string): WorkUnitRecord[] {
    return this.db
      .prepare(
        `SELECT id, parent_id AS parentId, ref, agent_id AS agentId, address_ref AS addressRef,
                task_id AS taskId, model, status, budget, used, claimed_by AS claimedBy,
                lease_until AS leaseUntil, stop_reason AS stopReason, result_ref AS resultRef,
                context_ref AS contextRef, archived_at AS archivedAt
           FROM work_units WHERE parent_id = ? ORDER BY rowid ASC`,
      )
      .all(parentId) as unknown as WorkUnitRecord[];
  }

  /**
   * 第九刀 C9-C：某个 task 主体当前**在跑**的 WorkUnit 条数。
   *
   * 只做一件事：`status = 'running'` 且 `task_id = ?` 的计数。读面用它是为了给
   * `deriveStage()` 一个正向信号（>0 才提升到 `running`）；为 0 不代表「没在跑」，
   * 只代表「这一列查不到在跑的回合」——所以派生规则里它只升不降。
   */
  countRunningByTask(taskId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM work_units WHERE task_id = ? AND status = 'running'")
      .get(taskId) as { n?: number | bigint } | undefined;
    const n = row?.n ?? 0;
    return typeof n === 'bigint' ? Number(n) : n;
  }

}

// ─── Integration ─────────────────────────────────────────────────────────────

export type { AddressBindingRow, IntegrationRow, PlatformInstanceRow, ChannelBindingRow, ChannelBindingScope } from './types.ts';

export class SqliteIntegrationRepo {
  constructor(private db: DatabaseSync) {}

  async create(data: Record<string, unknown>): Promise<IntegrationRow> {
    const id = (data['id'] as string) ?? generateId('int');
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO integrations (id, org_id, platform, display_name, enabled, config, forward_rules, last_verified_at, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      data['orgId'] as string,
      data['platform'] as string,
      data['displayName'] as string,
      (data['enabled'] as boolean) ? 1 : 0,
      toJson(data['config']),
      toJson(data['forwardRules'] ?? []),
      (data['lastVerifiedAt'] as string) ?? null,
      (data['lastError'] as string) ?? null,
      now,
      now,
    );
    return this.findById(id)!;
  }

  findById(id: string): IntegrationRow | undefined {
    const row = this.db.prepare('SELECT * FROM integrations WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  listByOrg(orgId: string): IntegrationRow[] {
    const rows = this.db.prepare('SELECT * FROM integrations WHERE org_id = ? ORDER BY platform, display_name').all(orgId) as Record<string, unknown>[];
    return rows.map(r => this.mapRow(r));
  }

  listByPlatform(orgId: string, platform: string): IntegrationRow[] {
    const rows = this.db.prepare('SELECT * FROM integrations WHERE org_id = ? AND platform = ? ORDER BY display_name').all(orgId, platform) as Record<string, unknown>[];
    return rows.map(r => this.mapRow(r));
  }

  async update(id: string, data: Record<string, unknown>): Promise<void> {
    const now = new Date().toISOString();
    const sets: string[] = [];
    const params: SQLInputValue[] = [];

    if (data['displayName'] !== undefined) { sets.push('display_name = ?'); params.push(data['displayName'] as string); }
    if (data['enabled'] !== undefined) { sets.push('enabled = ?'); params.push((data['enabled'] as boolean) ? 1 : 0); }
    if (data['config'] !== undefined) { sets.push('config = ?'); params.push(toJson(data['config'])); }
    if (data['forwardRules'] !== undefined) { sets.push('forward_rules = ?'); params.push(toJson(data['forwardRules'])); }
    if (data['lastVerifiedAt'] !== undefined) { sets.push('last_verified_at = ?'); params.push(data['lastVerifiedAt'] as string ?? null); }
    if (data['lastError'] !== undefined) { sets.push('last_error = ?'); params.push(data['lastError'] as string ?? null); }
    if (data['platform'] !== undefined) { sets.push('platform = ?'); params.push(data['platform'] as string); }

    if (sets.length === 0) return;
    sets.push('updated_at = ?');
    params.push(now);
    params.push(id);

    this.db.prepare(`UPDATE integrations SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  async delete(id: string): Promise<void> {
    this.db.prepare('DELETE FROM integrations WHERE id = ?').run(id);
  }

  private mapRow(r: Record<string, unknown>): IntegrationRow {
    return {
      id: r['id'] as string,
      orgId: r['org_id'] as string,
      platform: r['platform'] as string,
      displayName: r['display_name'] as string,
      enabled: !!(r['enabled'] as number),
      config: fromJson<Record<string, unknown>>(r['config'] as string),
      forwardRules: fromJson<Record<string, unknown>[]>(r['forward_rules'] as string),
      lastVerifiedAt: r['last_verified_at'] as string | null,
      lastError: r['last_error'] as string | null,
      createdAt: r['created_at'] as string,
      updatedAt: r['updated_at'] as string,
    };
  }
}

// ─── Messaging gateway: bot instances + channel bindings ─────────────────────

export class SqlitePlatformInstanceRepo {
  constructor(private db: DatabaseSync) {}

  async create(data: Record<string, unknown>): Promise<PlatformInstanceRow> {
    const id = (data['id'] as string) ?? generateId('bi');
    const now = new Date().toISOString();
    const capabilities = data['capabilities'];
    this.db
      .prepare(
        `INSERT INTO platform_instances (id, org_id, platform, label, config, capabilities, enabled, last_verified_at, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        data['orgId'] as string,
        data['platform'] as string,
        (data['label'] as string) ?? 'default',
        toJson(data['config'] ?? {}),
        capabilities === undefined || capabilities === null ? null : toJson(capabilities),
        data['enabled'] === false ? 0 : 1,
        (data['lastVerifiedAt'] as string) ?? null,
        (data['lastError'] as string) ?? null,
        now,
        now,
      );
    return this.findById(id)!;
  }

  findById(id: string): PlatformInstanceRow | undefined {
    const row = this.db.prepare('SELECT * FROM platform_instances WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  findByLabel(orgId: string, platform: string, label: string): PlatformInstanceRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM platform_instances WHERE org_id = ? AND platform = ? AND label = ?')
      .get(orgId, platform, label) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  listByOrg(orgId: string): PlatformInstanceRow[] {
    const rows = this.db
      .prepare('SELECT * FROM platform_instances WHERE org_id = ? ORDER BY platform, label')
      .all(orgId) as Record<string, unknown>[];
    return rows.map((r) => this.mapRow(r));
  }

  listByPlatform(orgId: string, platform: string): PlatformInstanceRow[] {
    const rows = this.db
      .prepare('SELECT * FROM platform_instances WHERE org_id = ? AND platform = ? ORDER BY label')
      .all(orgId, platform) as Record<string, unknown>[];
    return rows.map((r) => this.mapRow(r));
  }

  async update(id: string, data: Record<string, unknown>): Promise<void> {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    if (data['label'] !== undefined) { sets.push('label = ?'); params.push(data['label'] as string); }
    if (data['config'] !== undefined) { sets.push('config = ?'); params.push(toJson(data['config'])); }
    if (data['capabilities'] !== undefined) {
      sets.push('capabilities = ?');
      params.push(data['capabilities'] === null ? null : toJson(data['capabilities']));
    }
    if (data['enabled'] !== undefined) { sets.push('enabled = ?'); params.push(data['enabled'] ? 1 : 0); }
    if (data['lastVerifiedAt'] !== undefined) { sets.push('last_verified_at = ?'); params.push((data['lastVerifiedAt'] as string) ?? null); }
    if (data['lastError'] !== undefined) { sets.push('last_error = ?'); params.push((data['lastError'] as string) ?? null); }
    if (data['platform'] !== undefined) { sets.push('platform = ?'); params.push(data['platform'] as string); }
    if (sets.length === 0) return;
    sets.push('updated_at = ?');
    params.push(new Date().toISOString());
    params.push(id);
    this.db.prepare(`UPDATE platform_instances SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  async delete(id: string): Promise<void> {
    this.db.prepare('DELETE FROM platform_instances WHERE id = ?').run(id);
  }

  private mapRow(r: Record<string, unknown>): PlatformInstanceRow {
    return {
      id: r['id'] as string,
      orgId: r['org_id'] as string,
      platform: r['platform'] as string,
      label: r['label'] as string,
      config: fromJson<Record<string, unknown>>(r['config'] as string),
      capabilities: r['capabilities'] ? fromJson<Record<string, unknown>>(r['capabilities'] as string) : null,
      enabled: !!(r['enabled'] as number),
      lastVerifiedAt: r['last_verified_at'] as string | null,
      lastError: r['last_error'] as string | null,
      createdAt: r['created_at'] as string,
      updatedAt: r['updated_at'] as string,
    };
  }
}

export class SqliteChannelBindingRepo {
  constructor(private db: DatabaseSync) {}

  async create(data: Record<string, unknown>): Promise<ChannelBindingRow> {
    const id = (data['id'] as string) ?? generateId('cb');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO channel_bindings (id, org_id, scope, instance_id, native_id, kind, agent_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        data['orgId'] as string,
        data['scope'] as string,
        (data['instanceId'] as string) ?? null,
        (data['nativeId'] as string) ?? null,
        (data['kind'] as string) ?? null,
        data['agentId'] as string,
        now,
      );
    return this.findById(id)!;
  }

  findById(id: string): ChannelBindingRow | undefined {
    const row = this.db.prepare('SELECT * FROM channel_bindings WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  listByOrg(orgId: string): ChannelBindingRow[] {
    const rows = this.db
      .prepare('SELECT * FROM channel_bindings WHERE org_id = ? ORDER BY scope, instance_id, native_id')
      .all(orgId) as Record<string, unknown>[];
    return rows.map((r) => this.mapRow(r));
  }

  listByScope(orgId: string, scope: ChannelBindingScope): ChannelBindingRow[] {
    const rows = this.db
      .prepare('SELECT * FROM channel_bindings WHERE org_id = ? AND scope = ?')
      .all(orgId, scope) as Record<string, unknown>[];
    return rows.map((r) => this.mapRow(r));
  }

  async delete(id: string): Promise<void> {
    this.db.prepare('DELETE FROM channel_bindings WHERE id = ?').run(id);
  }

  private mapRow(r: Record<string, unknown>): ChannelBindingRow {
    return {
      id: r['id'] as string,
      orgId: r['org_id'] as string,
      scope: r['scope'] as ChannelBindingScope,
      instanceId: (r['instance_id'] as string | null) ?? null,
      nativeId: (r['native_id'] as string | null) ?? null,
      kind: (r['kind'] as string | null) ?? null,
      agentId: r['agent_id'] as string,
      createdAt: r['created_at'] as string,
    };
  }
}

// ─── Messaging gateway migration (legacy integrations → instances + bindings) ─

// ─── 邮箱地址绑定（第六刀 C1）─────────────────────────────────────────────────

/** `agent:<id>` —— `target_ref` 的唯一拼装点（§2.2，别处不得手拼）。 */
export function addressTargetRef(agentId: string): string {
  return `agent:${agentId}`;
}

/** SQLite 唯一约束违规：地址冲突的裁决依据是这个错误，不是读-再-写。 */
function isUniqueViolation(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { errcode?: number }).errcode;
  // 2067 = SQLITE_CONSTRAINT_UNIQUE, 1555 = SQLITE_CONSTRAINT_PRIMARYKEY
  if (code === 2067 || code === 1555) return true;
  return /UNIQUE constraint failed/i.test(err.message);
}

/**
 * 地址绑定的唯一写者与唯一读面（§2.2 / §2.4）。
 *
 * 三条纪律，都是为了让同一类 bug 在结构上无法表达：
 * 1. **唯一性由索引裁决**：`bind()` 直接 INSERT，让
 *    `uq_channel_bindings_address_active` 决定谁赢。先 SELECT 再 INSERT 会让两个
 *    并发写入者同时通过检查（TOCTOU），那正是 I1 要禁止的。
 * 2. **不按 org 限定解析**（H4）：`resolve()` / `findActive()` 的 WHERE 里没有
 *    `org_id`。地址是全局身份；org 只出现在「列表可见范围」这种展示语义里。
 * 3. **只能写自己**：`bind()` / `revoke()` 的入参没有 target 字段，目标恒为
 *    `agentId`。「改他人绑定」在这层 API 上**不可表达**（I5 的正面回答在工具面）。
 */
export class SqliteAddressBindingRepo {
  /** C10-A：地址生命周期留痕走与其他实体同一个唯一执行点（entity_type='address'）。 */
  private readonly transitions: SqliteStatusTransitionRepo;

  constructor(private db: DatabaseSync) {
    this.transitions = new SqliteStatusTransitionRepo(db);
  }

  /** 认领一个地址。唯一冲突的裁决权在 DB 部分唯一索引上。 */
  bind(input: { orgId: string; agentId: string; address: string }): AddressBindOutcome {
    const gate = this.parseBindable(input.address);
    if (!gate.ok) return gate.outcome;

    const address = input.address;
    // C10-A：slug 归属校验（防抢注）。全局唯一索引只防碰撞，不防「绑别人
    // 组织的 slug」；这道门让「这个 slug 属于哪个组织」在 bind 时可检查。
    // org 段来自唯一解析器 parseAddress（gate.value），不做第二次 split。
    const orgRow = this.db
      .prepare('SELECT org_slug FROM organizations WHERE id = ?')
      .get(input.orgId) as { org_slug: string | null } | undefined;
    const ownedSlug = orgRow?.org_slug ?? null;
    if (ownedSlug === null) {
      return {
        status: 'bounced',
        address,
        reason: 'unresolved_address',
        detail: 'org_slug_unset',
        hint: `Your organisation has no declared org_slug yet, so it owns no address namespace. Ask the org owner to declare a slug (registry), then bind <local>.<slug>@${MARKUS_MAIL_DOMAIN}.`,
        catchAllId: null,
      };
    }
    if (gate.value.orgSlug !== ownedSlug) {
      return {
        status: 'bounced',
        address,
        reason: 'unresolved_address',
        detail: 'org_slug_mismatch',
        hint: `The org segment "${gate.value.orgSlug}" is not your organisation's slug. Yours is "${ownedSlug}" — bind <local>.${ownedSlug}@${MARKUS_MAIL_DOMAIN} instead; binding another organisation's slug is squatting and is rejected.`,
        catchAllId: null,
      };
    }
    try {
      this.db
        .prepare(
          `INSERT INTO channel_bindings (id, org_id, scope, instance_id, native_id, kind, agent_id, address, created_at)
           VALUES (?, ?, 'address', NULL, NULL, 'agent', ?, ?, ?)`,
        )
        .run(generateId('cb'), input.orgId, input.agentId, address, new Date().toISOString());
      // C10-A：签发留痕。from_status 诚实反映前态：有过撤销行 = revoked，否则 unbound。
      const priorRevoked = this.db
        .prepare('SELECT 1 FROM channel_bindings WHERE address = ? AND revoked_at IS NOT NULL LIMIT 1')
        .get(address);
      this.transitions.record({
        entityType: 'address',
        entityId: address,
        fromStatus: priorRevoked !== undefined ? 'revoked' : 'unbound',
        toStatus: 'bound',
        changedById: input.agentId,
        changedByType: 'agent',
      });
      return { status: 'bound', address, targetRef: addressTargetRef(input.agentId) };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const existing = this.findActive(address);
      // 幂等：再绑一次自己的地址是 no-op，不是冲突 —— 同一个事实只有一种结局。
      if (existing && existing.agentId === input.agentId) {
        return { status: 'bound', address, targetRef: existing.targetRef, unchanged: true };
      }
      return {
        status: 'conflict',
        address,
        hint: `${address} is already bound to a different target. Ask its owner to release it (address_revoke) before claiming it; two active targets for one address is not representable.`,
      };
    }
  }

  /** 撤销自己的绑定：打 `revoked_at`，行保留（地址随即可以被重新认领）。 */
  revoke(input: { orgId: string; agentId: string; address: string }): AddressRevokeOutcome {
    // C10-A：撤销不加 slug 归属门 —— 释放自己的历史绑定不得被注册表状态锁死。
    const gate = this.parseBindable(input.address);
    if (!gate.ok) return gate.outcome;

    const address = input.address;
    const result = this.db
      .prepare(
        'UPDATE channel_bindings SET revoked_at = ? WHERE address = ? AND revoked_at IS NULL AND agent_id = ?',
      )
      .run(new Date().toISOString(), address, input.agentId);
    if (result.changes > 0) {
      // M1：源不得比路由活得久。
      //
      // `registerSource` 已经要求「地址先绑给自己」，所以源不可能生来无路由 —— 撤销是唯一
      // 能破坏这条不变量的操作，因此连带处置就写在这个唯一执行点，而不是在下游再为
      // 「无路由的源」加一套识别/退信/决策机制。修完之后该状态结构上不可表达。
      //
      // 只动还启用着的行：已停用的源保留它自己的停用原因，不被这次撤销覆写。
      // 原因写成可行动的提示（重新绑定 + 重新启用），不是一个不可解读的代码。
      this.db
        .prepare(
          `UPDATE external_sources
              SET enabled = 0,
                  last_error = ?,
                  updated_at = ?
            WHERE address = ? AND enabled = 1`,
        )
        .run(
          `address_revoked: ${address} was released; bind it again and re-enable this source to resume.`,
          new Date().toISOString(),
          address,
        );
      this.transitions.record({
        entityType: 'address',
        entityId: address,
        fromStatus: 'bound',
        toStatus: 'revoked',
        changedById: input.agentId,
        changedByType: 'agent',
      });
      return { status: 'revoked', address };
    }

    const existing = this.findActive(address);
    if (!existing) {
      return {
        status: 'not_bound',
        address,
        hint: `${address} has no active binding, so there is nothing to revoke.`,
      };
    }
    return {
      status: 'forbidden',
      address,
      hint: `${address} is bound to another target; only its owner can revoke it (I5). Ask the owner, or bind an address of your own.`,
    };
  }

  /**
   * 列出可见绑定：自己的（含已撤销，带状态）+ 可选本组织 active 绑定。
   * 只读；可见范围是展示语义，解析语义在 {@link resolve}。
   */
  listVisible(input: { orgId: string; agentId: string; includeOrg?: boolean }): AddressBindingRow[] {
    const own = this.db
      .prepare('SELECT * FROM address_bindings WHERE agent_id = ? ORDER BY created_at, id')
      .all(input.agentId) as Record<string, unknown>[];
    if (!input.includeOrg) return own.map((r) => this.mapRow(r));

    const orgRows = this.db
      .prepare(
        `SELECT * FROM address_bindings
          WHERE org_id = ? AND revoked_at IS NULL AND agent_id <> ?
          ORDER BY address`,
      )
      .all(input.orgId, input.agentId) as Record<string, unknown>[];
    return [...own, ...orgRows].map((r) => this.mapRow(r));
  }

  /** 一个地址当前是否被占用；被谁占用是 `agentId`，不是字符串推断。 */
  findActive(address: string): AddressBindingRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM address_bindings WHERE address = ? AND revoked_at IS NULL')
      .get(address) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  /**
   * 唯一解析入口（C2 的 `resolve()` 与 C3 的退信共用）：命中唯一 active 目标，
   * 或明确「没有」。**没有第三种悄悄丢掉**，也**不按当前 org 限定**（H4）。
   */
  resolve(address: string): AddressResolution {
    const parsed = parseAddress(address);
    // 非本域 / 格式非法 / 0 点平台地址 / ≥2 点：都不是可解析的内部收件人。
    if (!parsed.ok || parsed.value.kind !== 'markus') {
      return { matched: false, address, reason: 'unresolved_address' };
    }
    const row = this.findActive(parsed.value.address);
    if (!row) return { matched: false, address, reason: 'no_active_target' };
    return { matched: true, address: row.address, targetRef: row.targetRef, agentId: row.agentId };
  }

  /**
   * 解析阶段的拒绝，统一在这里产出：只有 `kind='markus'` 的地址可以认领。
   * bind / revoke 共用同一套判定，避免两条写路径各写一份规则。
   * C10-A：成功时把解析结果一并交出（归属校验读 org 段用），调用方不得再解析一次。
   */
  private parseBindable(
    raw: string,
  ):
    | { ok: true; value: Extract<MailAddressRef, { kind: 'markus' }> }
    | { ok: false; outcome: Extract<AddressBindOutcome, { status: 'bounced' }> } {
    const parsed = parseAddress(raw);
    if (!parsed.ok) {
      return {
        ok: false,
        outcome: {
          status: 'bounced',
          address: raw,
          reason: 'unresolved_address',
          detail: parsed.reason,
          hint: parsed.hint,
          catchAllId: null,
        },
      };
    }
    if (parsed.value.kind === 'platform') {
      return {
        ok: false,
        outcome: {
          status: 'bounced',
          address: raw,
          reason: 'unresolved_address',
          detail: 'platform_reserved',
          hint: `${raw} is a platform-reserved 0-dot address. Organisations cannot claim it; bind <local>.<org>@markus.global instead.`,
          catchAllId: null,
        },
      };
    }
    if (parsed.value.kind === 'external') {
      return {
        ok: false,
        outcome: {
          status: 'bounced',
          address: raw,
          reason: 'unresolved_address',
          detail: 'external_domain',
          hint: `${raw} is an external domain. Only <local>.<org>@markus.global addresses can be claimed on this platform.`,
          catchAllId: null,
        },
      };
    }
    return { ok: true, value: parsed.value };
  }

  private mapRow(r: Record<string, unknown>): AddressBindingRow {
    return {
      id: r['id'] as string,
      orgId: r['org_id'] as string,
      address: r['address'] as string,
      targetRef: r['target_ref'] as string,
      agentId: r['agent_id'] as string,
      kind: (r['kind'] as string | null) ?? null,
      revokedAt: (r['revoked_at'] as string | null) ?? null,
      createdAt: r['created_at'] as string,
    };
  }
}

// ─── C10-B：外部信号源（webhook / RSS）持久配置 + kill switch ──────────────────
//
// 唯一写者。enabled = 持久 kill switch（每 tick / 每 POST 现读 DB，无内存缓存）；
// cursor = RSS 水位。kind 闭集 {webhook, rss}；address 经唯一解析器 parseAddress
// 校验为可认领的 markus 组织地址（格式门；绑定归属由 service/工具层裁决）。

export type ExternalSourceKind = 'webhook' | 'rss';

export interface ExternalSourceRecord {
  id: string;
  orgId: string;
  agentId: string;
  kind: ExternalSourceKind;
  address: string;
  /** JSON 字符串（feedUrl / pollIntervalMs / token 等）。 */
  config: string;
  enabled: boolean;
  cursor: string | null;
  lastEventAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ExternalSourceRegisterOutcome =
  | { status: 'registered'; source: ExternalSourceRecord }
  | { status: 'bounced'; reason: 'invalid_kind' | 'invalid_address'; address: string; hint: string };

export class SqliteExternalSourceRepo {
  constructor(private db: DatabaseSync) {}

  /** 注册一个源。kind 闭集 + 地址格式门（唯一解析器）；不静默改写非法输入。 */
  register(input: {
    orgId: string; agentId: string; kind: string; address: string; config?: Record<string, unknown>;
  }): ExternalSourceRegisterOutcome {
    if (input.kind !== 'webhook' && input.kind !== 'rss') {
      return {
        status: 'bounced', reason: 'invalid_kind', address: input.address,
        hint: `kind must be "webhook" or "rss" (got ${JSON.stringify(input.kind)}).`,
      };
    }
    const parsed = parseAddress(input.address);
    if (!parsed.ok || parsed.value.kind !== 'markus') {
      return {
        status: 'bounced', reason: 'invalid_address', address: input.address,
        hint: `address must be a claimable <local>.<org>@${MARKUS_MAIL_DOMAIN} address (external domains / platform-reserved / malformed are rejected).`,
      };
    }
    const id = generateId('src');
    const now = new Date().toISOString();
    const config = JSON.stringify(input.config ?? {});
    this.db
      .prepare(
        `INSERT INTO external_sources (id, org_id, agent_id, kind, address, config, enabled, cursor, last_event_at, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, NULL, NULL, NULL, ?, ?)`,
      )
      .run(id, input.orgId, input.agentId, input.kind, parsed.value.address, config, now, now);
    return { status: 'registered', source: this.get(id)! };
  }

  get(id: string): ExternalSourceRecord | undefined {
    const row = this.db.prepare('SELECT * FROM external_sources WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return this.mapRow(row);
  }

  listByOrg(orgId: string): ExternalSourceRecord[] {
    const rows = this.db.prepare('SELECT * FROM external_sources WHERE org_id = ? ORDER BY created_at, id').all(orgId) as Record<string, unknown>[];
    return rows.map(r => this.mapRow(r));
  }

  listByAgent(orgId: string, agentId: string): ExternalSourceRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM external_sources WHERE org_id = ? AND agent_id = ? ORDER BY created_at, id')
      .all(orgId, agentId) as Record<string, unknown>[];
    return rows.map(r => this.mapRow(r));
  }

  listEnabledByKind(kind: ExternalSourceKind): ExternalSourceRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM external_sources WHERE kind = ? AND enabled = 1 ORDER BY created_at, id')
      .all(kind) as Record<string, unknown>[];
    return rows.map(r => this.mapRow(r));
  }

  /** kill switch：写 enabled 列（持久）。返回是否命中行。 */
  setEnabled(id: string, enabled: boolean): boolean {
    const result = this.db
      .prepare('UPDATE external_sources SET enabled = ?, updated_at = ? WHERE id = ?')
      .run(enabled ? 1 : 0, new Date().toISOString(), id);
    return result.changes > 0;
  }

  /** RSS 水位入库（重启不重扫全量）。lastEventAt 缺省时不动该列。 */
  updateCursor(id: string, cursor: string | null, lastEventAt?: string): void {
    const now = new Date().toISOString();
    if (lastEventAt !== undefined) {
      this.db.prepare('UPDATE external_sources SET cursor = ?, last_event_at = ?, updated_at = ? WHERE id = ?').run(cursor, lastEventAt, now, id);
    } else {
      this.db.prepare('UPDATE external_sources SET cursor = ?, updated_at = ? WHERE id = ?').run(cursor, now, id);
    }
  }

  recordError(id: string, error: string | null): void {
    this.db.prepare('UPDATE external_sources SET last_error = ?, updated_at = ? WHERE id = ?').run(error, new Date().toISOString(), id);
  }

  /**
   * C10-F: replace a source's config (currently only used to rotate the webhook
   * shared secret). Kept as its own writer so the secret has exactly one write
   * path — register() is create-only and must never be reused for rotation
   * (that would re-run the address ownership gate with a different answer).
   */
  setConfig(id: string, config: Record<string, unknown>): boolean {
    const result = this.db
      .prepare('UPDATE external_sources SET config = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(config), new Date().toISOString(), id);
    return result.changes > 0;
  }

  private mapRow(r: Record<string, unknown>): ExternalSourceRecord {
    return {
      id: r['id'] as string,
      orgId: r['org_id'] as string,
      agentId: r['agent_id'] as string,
      kind: r['kind'] as ExternalSourceKind,
      address: r['address'] as string,
      config: r['config'] as string,
      enabled: (r['enabled'] as number) !== 0,
      cursor: (r['cursor'] as string | null) ?? null,
      lastEventAt: (r['last_event_at'] as string | null) ?? null,
      lastError: (r['last_error'] as string | null) ?? null,
      createdAt: r['created_at'] as string,
      updatedAt: r['updated_at'] as string,
    };
  }
}

/** Outcome counters for {@link migrateMessagingGateway} (observability + tests). */
export interface MessagingGatewayMigrationStats {
  instancesCreated: number;
  instanceBindingsCreated: number;
  globalBindingsCreated: number;
  /** instance + global bindings created in this call. */
  bindingsCreated: number;
}

/**
 * Deterministic, collision-resistant id for a migrated gateway row.
 *
 * The first part is human-readable (`platform` for instances, `scope` for
 * bindings); the hash over the full tuple (NUL-separated, so concatenation is
 * unambiguous) keeps distinct tuples from ever producing the same id — a plain
 * `a_b_c` join could collide with `a` + `b_c` and silently drop a row.
 */
function stableGatewayId(prefix: string, firstPart: string, ...rest: string[]): string {
  const hash = createHash('sha1').update([firstPart, ...rest].join('\u0000')).digest('hex').slice(0, 12);
  return `${prefix}_${firstPart}_${hash}`;
}

/**
 * Read the legacy `config.agentId` binding out of a raw config blob.
 * Must match `AGENT_BINDING_FIELD.name` in `@markus/comms` (the manifest field
 * that names the target agent). Returns `undefined` for absent / blank / broken
 * JSON — a malformed blob must never abort the migration.
 */
function readLegacyAgentId(config: string): string | undefined {
  try {
    const parsed = JSON.parse(config) as Record<string, unknown>;
    const raw = parsed?.['agentId'];
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Resolve the org Secretary straight from the `agents` table (shared predicate). */
function findSecretaryAgentId(db: DatabaseSync, orgId: string): string | undefined {
  const rows = db
    .prepare(
      `SELECT id, name, role_name, agent_role, team_id FROM agents
       WHERE org_id = ? AND (deleted_at IS NULL OR deleted_at = '')`,
    )
    .all(orgId) as Array<{ id: string; name: string; role_name: string; agent_role: string; team_id: string | null }>;
  return pickOrgSecretary(
    rows.map((r) => ({
      id: r.id,
      name: r.name,
      role: r.role_name,
      agentRole: r.agent_role,
      teamId: r.team_id ?? undefined,
    })),
  )?.id;
}

/**
 * One-shot, incremental, idempotent migration of legacy `integrations` rows into
 * `platform_instances` + `channel_bindings` (see docs/architecture/messaging-gateway.md
 * §5.2/§5.3).
 *
 * Contract — every step is safe to re-run and never overwrites user edits:
 *   1. each `integrations` row → `platform_instances` (`label='default'`), the
 *      `config` column copied **byte-for-byte from the raw string** (never
 *      `JSON.parse`d + re-`stringify`d), guarded by `INSERT OR IGNORE` on
 *      `UNIQUE(org_id, platform, label)`;
 *   2. a non-empty `config.agentId` → one `instance`-scope binding;
 *   3. an org left with **no** binding → `global → Secretary` (shared predicate).
 *
 * The legacy table is only read here — it is never modified or deleted.
 */
export function migrateMessagingGateway(db: DatabaseSync): MessagingGatewayMigrationStats {
  const rows = db
    .prepare('SELECT id, org_id, platform, enabled, config FROM integrations')
    .all() as Array<{ id: string; org_id: string; platform: string; enabled: number; config: string }>;

  let instancesCreated = 0;
  let instanceBindingsCreated = 0;
  let globalBindingsCreated = 0;
  const orgs = new Set<string>();

  for (const row of rows) {
    orgs.add(row.org_id);
    const label = 'default';
    const instanceId = stableGatewayId('bi', row.platform, row.org_id, label);

    // 1) instance row — config copied verbatim (raw string, never re-encoded).
    const ins = db
      .prepare(
        `INSERT OR IGNORE INTO platform_instances (id, org_id, platform, label, config, enabled)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(instanceId, row.org_id, row.platform, label, row.config, row.enabled ? 1 : 0);
    if (Number(ins.changes) > 0) instancesCreated += 1;

    // 2) legacy agentId → instance-scope binding (explicit guard: the unique
    //    index cannot de-duplicate NULL instance_id/native_id rows).
    const agentId = readLegacyAgentId(row.config);
    if (agentId) {
      const bind = db
        .prepare(
          `INSERT INTO channel_bindings (id, org_id, scope, instance_id, native_id, kind, agent_id)
           SELECT ?, ?, 'instance', ?, NULL, NULL, ?
           WHERE NOT EXISTS (
             SELECT 1 FROM channel_bindings WHERE org_id = ? AND scope = 'instance' AND instance_id = ?
           )`,
        )
        .run(stableGatewayId('cb', 'instance', row.org_id, instanceId), row.org_id, instanceId, agentId, row.org_id, instanceId);
      if (Number(bind.changes) > 0) instanceBindingsCreated += 1;
    }
  }

  // 3) never leave a migrated org without a route: seed global → Secretary.
  for (const orgId of orgs) {
    const existing = db.prepare('SELECT 1 FROM channel_bindings WHERE org_id = ? LIMIT 1').get(orgId);
    if (existing) continue;
    const secretaryId = findSecretaryAgentId(db, orgId);
    if (!secretaryId) continue;
    const bind = db
      .prepare(
        `INSERT INTO channel_bindings (id, org_id, scope, instance_id, native_id, kind, agent_id)
         SELECT ?, ?, 'global', NULL, NULL, NULL, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM channel_bindings WHERE org_id = ? AND scope = 'global'
         )`,
      )
      .run(stableGatewayId('cb', 'global', orgId), orgId, secretaryId, orgId);
    if (Number(bind.changes) > 0) globalBindingsCreated += 1;
  }

  return {
    instancesCreated,
    instanceBindingsCreated,
    globalBindingsCreated,
    bindingsCreated: instanceBindingsCreated + globalBindingsCreated,
  };
}

/** Where {@link resolveInstanceConfig} sourced its answer from. */
export interface ResolvedInstanceConfig {
  source: 'instance' | 'legacy';
  config: Record<string, unknown>;
  enabled: boolean;
}

/**
 * Dual-read primitive: prefer the new `platform_instances` table, fall back to
 * the legacy `integrations` row when a platform has no instance yet.
 *
 * This codifies the §5.2 "dual-read window" contract for the slices that rewire
 * the read path (G2/G3). G1 exports it but wires it into **nothing** — behaviour
 * is therefore unchanged for every existing consumer.
 */
export function resolveInstanceConfig(
  db: DatabaseSync,
  orgId: string,
  platform: string,
  label = 'default',
): ResolvedInstanceConfig | undefined {
  const inst = db
    .prepare('SELECT config, enabled FROM platform_instances WHERE org_id = ? AND platform = ? AND label = ?')
    .get(orgId, platform, label) as { config: string; enabled: number } | undefined;
  if (inst) {
    return { source: 'instance', config: fromJson<Record<string, unknown>>(inst.config), enabled: !!inst.enabled };
  }
  const legacy = db
    .prepare('SELECT config, enabled FROM integrations WHERE org_id = ? AND platform = ? LIMIT 1')
    .get(orgId, platform) as { config: string; enabled: number } | undefined;
  if (legacy) {
    return { source: 'legacy', config: fromJson<Record<string, unknown>>(legacy.config), enabled: !!legacy.enabled };
  }
  return undefined;
}

// ─── Read Cursors (unread tracking) ──────────────────────────────────────────

export interface ReadCursorRow {
  userId: string;
  conversationKey: string;
  lastReadAt: string;
  lastReadId: string | null;
  updatedAt: string;
}

export class SqliteReadCursorRepo {
  constructor(private db: DatabaseSync) {}

  setReadCursor(userId: string, conversationKey: string, lastReadAt: string, lastReadId?: string): void {
    this.setReadCursors(userId, [{ conversationKey, lastReadAt, lastReadId }]);
  }

  /**
   * Advance several read cursors in ONE transaction.
   *
   * Opening one agent's chat marks every session that belongs to that agent as
   * read (Team.tsx pushes them as "active"), so a single page load was issuing
   * one POST — and therefore one autocommit/fsync — per conversation. Measured
   * on a real account: 247 distinct keys, 315 ms of simultaneous requests, and
   * 495 requests when several UI surfaces reacted at once.
   *
   * The semantics are unchanged (each key keeps its own cursor); only the number
   * of commits drops from N to 1.
   */
  setReadCursors(
    userId: string,
    entries: ReadonlyArray<{ conversationKey: string; lastReadAt: string; lastReadId?: string }>,
  ): void {
    if (entries.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO user_read_cursors (user_id, conversation_key, last_read_at, last_read_id, updated_at)
       VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT(user_id, conversation_key) DO UPDATE SET
         last_read_at = excluded.last_read_at,
         last_read_id = COALESCE(excluded.last_read_id, last_read_id),
         updated_at = datetime('now')`
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const e of entries) stmt.run(userId, e.conversationKey, e.lastReadAt, e.lastReadId ?? null);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getReadCursors(userId: string): ReadCursorRow[] {
    return this.db.prepare(
      `SELECT user_id AS userId, conversation_key AS conversationKey,
              last_read_at AS lastReadAt, last_read_id AS lastReadId,
              updated_at AS updatedAt
       FROM user_read_cursors WHERE user_id = ?`
    ).all(userId) as unknown as ReadCursorRow[];
  }

  getUnreadCounts(userId: string): Record<string, number> {
    const cursors = this.getReadCursors(userId);
    const result: Record<string, number> = {};

    for (const cursor of cursors) {
      const key = cursor.conversationKey;
      if (key.startsWith('session:')) {
        const sessionId = key.slice('session:'.length);
        // Only count sessions this user owns.
        //
        // A cursor can outlive an ownership change, and an admin browsing
        // another user's session creates a cursor for it. getSessionAgentMap()
        // maps EVERY session, so the client-side "session maps to an agent"
        // filter cannot catch this: it gladly maps somebody else's session and
        // counts it toward the wrong person's badge. Measured on real data: one
        // admin held 41 cursors for sessions owned by other users, surfacing
        // 190 messages that were never theirs.
        const owned = this.db
          .prepare(`SELECT 1 AS ok FROM chat_sessions WHERE id = ? AND user_id = ?`)
          .get(sessionId, userId);
        if (!owned) continue;
        // The reader's own messages are never unread TO THEM.
        //
        // `role = 'user'` in a chat_sessions row is always the session owner's
        // own prompt (a session has exactly one user_id). Counting those made
        // the badge on the agent you just messaged grow by TWO per exchange
        // (your prompt + their reply) - and it grew even while that very
        // conversation was open on screen, which is the one place a "waiting for
        // you" number can never be true.
        const row = this.db.prepare(
          `SELECT COUNT(*) as cnt FROM chat_messages
           WHERE session_id = ? AND created_at > ? AND role != 'user'`
        ).get(sessionId, cursor.lastReadAt) as { cnt: number } | undefined;
        if (row && row.cnt > 0) result[key] = row.cnt;
      } else if (key.startsWith('channel:')) {
        const channel = key.slice('channel:'.length);
        // Never report unread for a conversation that can no longer be opened.
        //
        // Team channels are *synthetic* (`group:<teamId>` — they have no
        // group_chats row; verified on the live DB). Deleting a team therefore
        // removes every handle on the conversation while leaving its
        // channel_messages and this read cursor behind. The cursor then reports
        // unread forever for a channel no client can render or open to clear,
        // inflating aggregates with counts that have no row anywhere.
        //
        // Measured on real data before this check: two deleted teams contributed
        // 4 such messages, so the mobile Team badge read 8 while only 4 unread
        // were visible as dots — the badge could never be cleared by reading.
        if (channel.startsWith('group:team_')) {
          const teamId = channel.slice('group:'.length);
          const team = this.db.prepare(`SELECT 1 AS ok FROM teams WHERE id = ?`).get(teamId);
          if (!team) continue;
        }
        // Same rule as sessions: a message the reader posted themselves is not
        // unread for them. Other humans' messages in the same channel still
        // count - only the exact `sender_id = <reader>` + `human` pair is
        // skipped (agents post with sender_type 'agent', never as the reader).
        const row = this.db.prepare(
          `SELECT COUNT(*) as cnt FROM channel_messages
           WHERE channel = ? AND created_at > ?
             AND NOT (sender_type = 'human' AND sender_id = ?)`
        ).get(channel, cursor.lastReadAt, userId) as { cnt: number } | undefined;
        if (row && row.cnt > 0) result[key] = row.cnt;
      }
    }

    return result;
  }

  getSessionAgentMap(): Record<string, string> {
    const rows = this.db.prepare(
      `SELECT id, agent_id FROM chat_sessions`
    ).all() as { id: string; agent_id: string }[];
    const result: Record<string, string> = {};
    for (const r of rows) result[r.id] = r.agent_id;
    return result;
  }

  markAllRead(userId: string): void {
    const ts = now();
    // Update all existing cursors
    this.db.prepare(
      `UPDATE user_read_cursors SET last_read_at = ?, updated_at = datetime('now') WHERE user_id = ?`
    ).run(ts, userId);

    // Create cursors for sessions that don't have one
    this.db.exec(`
      INSERT OR IGNORE INTO user_read_cursors (user_id, conversation_key, last_read_at, updated_at)
      SELECT '${userId}', 'session:' || s.id, '${ts}', datetime('now')
      FROM chat_sessions s WHERE s.user_id = '${userId}'
    `);

    // Create cursors for channels user is a member of
    this.db.exec(`
      INSERT OR IGNORE INTO user_read_cursors (user_id, conversation_key, last_read_at, updated_at)
      SELECT '${userId}', 'channel:' || gc.channel_key, '${ts}', datetime('now')
      FROM group_chats gc
      JOIN group_chat_members gcm ON gcm.group_chat_id = gc.id
      WHERE gcm.member_id = '${userId}'
    `);
  }
}

// ─── Workflow Run Repo ────────────────────────────────────────────────────────

export interface WorkflowRunRow {
  id: string;
  team_id: string;
  workflow_name: string;
  run_number: number;
  requirement_id: string;
  task_ids: string;
  params: string;
  role_mapping: string;
  status: string;
  triggered_by: string;
  project_id: string | null;
  started_at: string;
  completed_at: string | null;
  /** Template at run start (JSON) + its version and content hash. */
  template_version?: string | null;
  template_hash?: string | null;
  template_snapshot?: string | null;
}

export class SqliteWorkflowRunRepo {
  constructor(private db: DatabaseSync) {}

  async create(row: WorkflowRunRow): Promise<void> {
    this.db.prepare(
      `INSERT INTO workflow_runs (id, team_id, workflow_name, run_number, requirement_id, task_ids, params, role_mapping, status, triggered_by, project_id, started_at, completed_at, template_version, template_hash, template_snapshot)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      row.id, row.team_id, row.workflow_name, row.run_number,
      row.requirement_id, row.task_ids, row.params, row.role_mapping,
      row.status, row.triggered_by, row.project_id,
      row.started_at, row.completed_at,
      row.template_version ?? null, row.template_hash ?? null, row.template_snapshot ?? null,
    );
  }

  async findById(id: string): Promise<WorkflowRunRow | null> {
    const r = this.db.prepare('SELECT * FROM workflow_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this._map(r) : null;
  }

  async findByTeamAndWorkflow(teamId: string, workflowName: string, limit = 20): Promise<WorkflowRunRow[]> {
    return (this.db.prepare(
      'SELECT * FROM workflow_runs WHERE team_id = ? AND workflow_name = ? ORDER BY run_number DESC LIMIT ?'
    ).all(teamId, workflowName, limit) as Record<string, unknown>[]).map(r => this._map(r));
  }

  async findByRequirementId(requirementId: string): Promise<WorkflowRunRow | null> {
    const r = this.db.prepare('SELECT * FROM workflow_runs WHERE requirement_id = ?').get(requirementId) as Record<string, unknown> | undefined;
    return r ? this._map(r) : null;
  }

  async updateStatus(id: string, status: string, completedAt?: string): Promise<void> {
    if (completedAt) {
      this.db.prepare('UPDATE workflow_runs SET status = ?, completed_at = ? WHERE id = ?').run(status, completedAt, id);
    } else {
      this.db.prepare('UPDATE workflow_runs SET status = ? WHERE id = ?').run(status, id);
    }
  }

  async getNextRunNumber(teamId: string, workflowName: string): Promise<number> {
    const r = this.db.prepare(
      'SELECT COALESCE(MAX(run_number), 0) as max_num FROM workflow_runs WHERE team_id = ? AND workflow_name = ?'
    ).get(teamId, workflowName) as { max_num: number } | undefined;
    return (r?.max_num ?? 0) + 1;
  }

  async findRunning(teamId: string, workflowName: string): Promise<WorkflowRunRow[]> {
    return (this.db.prepare(
      'SELECT * FROM workflow_runs WHERE team_id = ? AND workflow_name = ? AND status = ?'
    ).all(teamId, workflowName, 'running') as Record<string, unknown>[]).map(r => this._map(r));
  }

  async findAllRunning(): Promise<WorkflowRunRow[]> {
    return (this.db.prepare(
      'SELECT * FROM workflow_runs WHERE status = ?'
    ).all('running') as Record<string, unknown>[]).map(r => this._map(r));
  }

  private _map(r: Record<string, unknown>): WorkflowRunRow {
    return {
      id: r['id'] as string,
      team_id: r['team_id'] as string,
      workflow_name: r['workflow_name'] as string,
      run_number: r['run_number'] as number,
      requirement_id: r['requirement_id'] as string,
      task_ids: r['task_ids'] as string,
      params: r['params'] as string,
      role_mapping: r['role_mapping'] as string,
      status: r['status'] as string,
      triggered_by: r['triggered_by'] as string,
      project_id: (r['project_id'] as string) ?? null,
      started_at: r['started_at'] as string,
      completed_at: (r['completed_at'] as string) ?? null,
      template_version: (r['template_version'] as string) ?? null,
      template_hash: (r['template_hash'] as string) ?? null,
      template_snapshot: (r['template_snapshot'] as string) ?? null,
    };
  }
}

// ─── Workflow Schedule Repo ──────────────────────────────────────────────────

export interface WorkflowScheduleRow {
  team_id: string;
  workflow_name: string;
  schedule: string;
  next_run_at: string | null;
  total_runs: number;
  last_run_at: string | null;
  paused: number;
  last_role_mapping: string;
  updated_at: string;
}

export class SqliteWorkflowScheduleRepo {
  constructor(private db: DatabaseSync) {}

  async upsert(row: WorkflowScheduleRow): Promise<void> {
    this.db.prepare(
      `INSERT INTO workflow_schedules (team_id, workflow_name, schedule, next_run_at, total_runs, last_run_at, paused, last_role_mapping, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(team_id, workflow_name) DO UPDATE SET
         schedule = excluded.schedule,
         next_run_at = excluded.next_run_at,
         total_runs = excluded.total_runs,
         last_run_at = excluded.last_run_at,
         paused = excluded.paused,
         last_role_mapping = excluded.last_role_mapping,
         updated_at = datetime('now')`
    ).run(
      row.team_id, row.workflow_name, row.schedule,
      row.next_run_at, row.total_runs, row.last_run_at,
      row.paused, row.last_role_mapping,
    );
  }

  async findAll(): Promise<WorkflowScheduleRow[]> {
    return (this.db.prepare(
      'SELECT * FROM workflow_schedules'
    ).all() as Record<string, unknown>[]).map(r => this._map(r));
  }

  async findByTeam(teamId: string): Promise<WorkflowScheduleRow[]> {
    return (this.db.prepare(
      'SELECT * FROM workflow_schedules WHERE team_id = ?'
    ).all(teamId) as Record<string, unknown>[]).map(r => this._map(r));
  }

  async remove(teamId: string, workflowName: string): Promise<void> {
    this.db.prepare(
      'DELETE FROM workflow_schedules WHERE team_id = ? AND workflow_name = ?'
    ).run(teamId, workflowName);
  }

  private _map(r: Record<string, unknown>): WorkflowScheduleRow {
    return {
      team_id: r['team_id'] as string,
      workflow_name: r['workflow_name'] as string,
      schedule: r['schedule'] as string,
      next_run_at: (r['next_run_at'] as string) ?? null,
      total_runs: r['total_runs'] as number,
      last_run_at: (r['last_run_at'] as string) ?? null,
      paused: r['paused'] as number,
      last_role_mapping: r['last_role_mapping'] as string,
      updated_at: r['updated_at'] as string,
    };
  }
}

// ─── Pending Callback Repo ───────────────────────────────────────────────────

export class SqlitePendingCallbackRepo {
  constructor(private db: DatabaseSync) {}

  save(cb: { id: string; agentId: string; originSessionId: string; type: string; deliveryMode?: string; command?: string; note?: string; correlationId?: string; originScenario?: string; workUnitRef?: string; wakeAt?: number; recurringMs?: number; registeredAt: number; timeoutMs: number }): void {
    this.db.prepare(
      `INSERT OR REPLACE INTO pending_callbacks (id, agent_id, origin_session_id, type, delivery_mode, command, note, correlation_id, origin_scenario, work_unit_ref, wake_at, recurring_ms, registered_at, timeout_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      cb.id, cb.agentId, cb.originSessionId, cb.type, cb.deliveryMode ?? 'in_session',
      cb.command ?? null, cb.note ?? null, cb.correlationId ?? null,
      cb.originScenario ?? null, cb.workUnitRef ?? null,
      cb.wakeAt ?? null, cb.recurringMs ?? null, cb.registeredAt, cb.timeoutMs,
    );
  }

  remove(id: string): void {
    this.db.prepare('DELETE FROM pending_callbacks WHERE id = ?').run(id);
  }

  /**
   * P3 precondition -- claim one due callback for THIS process before delivering it.
   *
   * The registry loads every persisted callback into process memory at startup, so
   * without a claim two processes both see the same due wakeup and both deliver it.
   * The sibling table mailbox_items already carries claimed_by/lease_until for
   * exactly this reason; this brings the callback queue to the same standard.
   *
   * The WHERE clause IS the mechanism: it succeeds only when nobody holds a live
   * lease. An expired lease is claimable again, so a crashed holder's work resumes
   * instead of being stranded forever.
   *
   * Both columns are nullable, so rows written before this change read as
   * unclaimed and become claimable -- old data stays readable, no rewrite.
   */
  claim(id: string, owner: string, leaseMs: number, now = Date.now()): boolean {
    const res = this.db.prepare(
      'UPDATE pending_callbacks SET claimed_by = ?, lease_until = ? '
      + 'WHERE id = ? AND (claimed_by IS NULL OR lease_until IS NULL OR lease_until <= ?)',
    ).run(owner, now + leaseMs, id, now);
    return (res.changes ?? 0) > 0;
  }

  loadAll(): Array<{ id: string; agentId: string; originSessionId: string; type: string; deliveryMode?: string; command?: string; note?: string; correlationId?: string; originScenario?: string; workUnitRef?: string; wakeAt?: number; recurringMs?: number; registeredAt: number; timeoutMs: number }> {
    const rows = this.db.prepare('SELECT * FROM pending_callbacks').all() as Record<string, unknown>[];
    return rows.map(r => ({
      id: r['id'] as string,
      agentId: r['agent_id'] as string,
      originSessionId: r['origin_session_id'] as string,
      type: r['type'] as string,
      deliveryMode: (r['delivery_mode'] as string | null) ?? undefined,
      command: (r['command'] as string | null) ?? undefined,
      note: (r['note'] as string | null) ?? undefined,
      correlationId: (r['correlation_id'] as string | null) ?? undefined,
      originScenario: (r['origin_scenario'] as string | null) ?? undefined,
      workUnitRef: (r['work_unit_ref'] as string | null) ?? undefined,
      wakeAt: (r['wake_at'] as number | null) ?? undefined,
      recurringMs: (r['recurring_ms'] as number | null) ?? undefined,
      registeredAt: r['registered_at'] as number,
      timeoutMs: r['timeout_ms'] as number,
    }));
  }
}

// ─── R9-2: Agent Subscriptions (declared waits) ─────────────────────────────

/** Storage-facing shape of a wait. Structural only: core owns the union types. */
export interface AgentSubscriptionRow {
  id: string;
  agentId: string;
  wakeOn?: { sourceType?: string };
  note?: string;
  createdAt: number;
  expiresAt: number;
  firedAt?: number;
}

/**
 * The durable mirror of core's `TriggerRegistry` (R9-2).
 *
 * Deliberately holds **no rule of its own**: no expiry judgement, no de-duplication, no
 * rewriting of what the agent asked for. Core's registry is the only writer and the only
 * judge; this class only mirrors it (`save` / `remove` / `loadAll`).
 *
 * "One wait per agent" is enforced by the schema (`agent_id` PRIMARY KEY), so `save` is a
 * plain upsert and recovery never needs a tie-break rule -- a tie-break rule invented at
 * recovery time would be a second interpretation of the same invariant.
 */
export class SqliteSubscriptionRepo {
  constructor(private db: DatabaseSync) {}

  save(sub: AgentSubscriptionRow): void {
    this.db.prepare(
      // The legacy `once` column is left at its schema default: a wait is a standing
      // condition (a match wakes, it does not end the wait) — see core's TriggerRegistry.
      `INSERT OR REPLACE INTO agent_subscriptions
         (agent_id, id, wake_on, note, created_at, expires_at, fired_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      sub.agentId,
      sub.id,
      sub.wakeOn === undefined ? null : JSON.stringify(sub.wakeOn),
      sub.note ?? null,
      sub.createdAt,
      sub.expiresAt,
      sub.firedAt ?? null,
    );
  }

  remove(id: string): void {
    this.db.prepare('DELETE FROM agent_subscriptions WHERE id = ?').run(id);
  }

  /**
   * Every persisted wait, oldest first (stable order for recovery logs).
   *
   * A row whose `wake_on` payload cannot be parsed is returned **without** a condition
   * rather than dropped: the deadline alone still produces the wake, so the promise to
   * come back survives a corrupt condition. It is logged loudly instead of failing the
   * whole recovery (one bad row must not silence every other wait).
   */
  loadAll(): AgentSubscriptionRow[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_subscriptions ORDER BY created_at ASC, agent_id ASC')
      .all() as Record<string, unknown>[];
    return rows.map(r => {
      const out: AgentSubscriptionRow = {
        id: r['id'] as string,
        agentId: r['agent_id'] as string,
        createdAt: r['created_at'] as number,
        expiresAt: r['expires_at'] as number,
      };
      const note = r['note'] as string | null;
      if (note !== null && note !== undefined) out.note = note;
      const firedAt = r['fired_at'] as number | null;
      if (firedAt !== null && firedAt !== undefined) out.firedAt = firedAt;
      const rawCond = r['wake_on'] as string | null;
      if (rawCond) {
        try {
          out.wakeOn = JSON.parse(rawCond) as AgentSubscriptionRow['wakeOn'];
        } catch (err) {
          log.warn('Unreadable persisted wake condition -- keeping the deadline only', {
            subscriptionId: out.id,
            agentId: out.agentId,
            error: String(err),
          });
        }
      }
      return out;
    });
  }
}

// ─── Auto-migration: task_logs + agent_activity_logs -> execution_stream_logs ─

export function migrateToExecutionStreamLogs(db: DatabaseSync): void {
  // 探测改用 LIMIT 1：只需知道表是否为空，COUNT(*) 在百万级大表上每次启动
  // 都是全表扫描（曾显著拖慢启动）。真正回填逻辑仍由版本门（v3）控制，
  // 此守卫只兜底异常路径。
  const probe = db.prepare('SELECT 1 AS one FROM execution_stream_logs LIMIT 1').get() as { one?: number } | undefined;
  if (probe !== undefined) return;

  runInTransaction(db, () => {
    const taskLogCount = (db.prepare('SELECT COUNT(*) as cnt FROM task_logs').get() as { cnt: number }).cnt;
    if (taskLogCount > 0) {
      db.exec(`
        INSERT INTO execution_stream_logs (id, source_type, source_id, agent_id, seq, type, content, metadata, execution_round, created_at)
        SELECT id, 'task', task_id, agent_id, seq, type, content, metadata, execution_round, created_at
        FROM task_logs
      `);
      log.info(`Migration: copied ${taskLogCount} task_logs to execution_stream_logs`);
    }

    const actLogCount = (db.prepare('SELECT COUNT(*) as cnt FROM agent_activity_logs').get() as { cnt: number }).cnt;
    if (actLogCount > 0) {
      db.exec(`
        INSERT INTO execution_stream_logs (id, source_type, source_id, agent_id, seq, type, content, metadata, execution_round, created_at)
        SELECT 'alog_' || id, 'activity', activity_id,
               COALESCE((SELECT agent_id FROM agent_activities WHERE id = activity_id), ''),
               seq, type, content, metadata, NULL, created_at
        FROM agent_activity_logs
      `);
      log.info(`Migration: copied ${actLogCount} agent_activity_logs to execution_stream_logs`);
    }
  });
}

// ─── 删除异步化：Durable deletion jobs ────────────────────────────────────────

/**
 * A deletion job row — the ONLY durable truth about "this delete is still owed".
 *
 * Structural only: the org-manager's `DeletionJobService` owns the meaning of
 * `kind` / `status` and every policy (lease length, attempt ceiling, what a retry
 * means). This repo deliberately exposes **narrow operations**, never a generic
 * `updateStatus(id, status)`: a general setter is exactly the hole through which a
 * second writer grows.
 */
export interface DeletionJobRow {
  id: string;
  orgId: string;
  kind: string;
  status: string;
  teamId?: string;
  agentIds: string[];
  humanUserIds: string[];
  /** Absolute paths to remove — already validated by the sole writer. Empty = runtime-only. */
  paths: string[];
  /** Write-once snapshot for the UI, taken before the object itself was deleted. */
  labels: string[];
  error?: string;
  createdAt: string;
  updatedAt: string;
  /** First claim time — never refreshed by an explicit retry. */
  startedAt?: string;
  finishedAt?: string;
}

/**
 * Durable deletion jobs. Narrow, policy-free operations only.
 *
 * Timestamps are all written through `now()` (ISO-8601 UTC) — mixing
 * `datetime('now')` and ISO would silently break string ordering.
 *
 * There is no lease and no attempt counter: see the table comment. The only
 * zombie rule is "any `running` row seen at boot is orphaned" (`reclaimOrphaned`).
 */
export class SqliteDeletionJobRepo {
  constructor(private db: DatabaseSync) {}

  create(row: DeletionJobRow): void {
    this.db.prepare(
      `INSERT INTO deletion_jobs
         (id, org_id, kind, status, team_id, agent_ids, human_user_ids, paths, labels,
          error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.orgId,
      row.kind,
      row.status,
      row.teamId ?? null,
      arrayToJson(row.agentIds),
      arrayToJson(row.humanUserIds),
      arrayToJson(row.paths),
      arrayToJson(row.labels),
      row.error ?? null,
      row.createdAt,
      row.updatedAt,
    );
  }

  findById(id: string): DeletionJobRow | undefined {
    const r = this.db.prepare('SELECT * FROM deletion_jobs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? this._map(r) : undefined;
  }

  /**
   * Atomically claim the oldest `pending` job: `pending -> running`.
   * Returns undefined when nothing is pending.
   *
   * The conditional WHERE is what makes the handoff atomic: a row already moved on
   * by another writer yields `changes === 0`. `started_at` is set once (COALESCE) —
   * a retry must not rewrite "first claimed at".
   */
  claimNext(): DeletionJobRow | undefined {
    return runInTransaction(this.db, () => {
      const row = this.db
        .prepare(`SELECT id FROM deletion_jobs WHERE status = 'pending' ORDER BY created_at ASC LIMIT 1`)
        .get() as { id?: string } | undefined;
      const id = row?.id;
      if (!id) return undefined;

      const ts = now();
      const res = this.db
        .prepare(
          `UPDATE deletion_jobs
              SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE id = ? AND status = 'pending'`,
        )
        .run(ts, ts, id);
      if (Number(res.changes) !== 1) return undefined;
      return this.findById(id);
    });
  }

  /**
   * Terminal writes are guarded by `AND status = 'running'`.
   *
   * Without the guard, a holder whose row was already reclaimed (boot scan) or
   * retried can still stamp `done` over a row that is now `pending` — the same
   * class of bug as an unguarded claim. Returns whether the write landed, so the
   * runner can tell "I own it" from "I lost it".
   */
  markDone(id: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE deletion_jobs
            SET status = 'done', error = NULL, finished_at = ?, updated_at = ?
          WHERE id = ? AND status = 'running'`,
      )
      .run(now(), now(), id);
    return Number(res.changes) === 1;
  }

  markFailed(id: string, error: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE deletion_jobs
            SET status = 'failed', error = ?, finished_at = ?, updated_at = ?
          WHERE id = ? AND status = 'running'`,
      )
      .run(error.slice(0, 2000), now(), now(), id);
    return Number(res.changes) === 1;
  }

  /**
   * Startup recovery — the ONLY zombie rule. Under one drainer per DB, a `running`
   * row can only be left behind by a process that died, so at boot every `running`
   * row is by definition orphaned. Reclaim them all to `pending` (re-running is
   * safe: every target is force-removed).
   *
   * Deliberately not periodic: at runtime a `running` row belongs to this process's
   * live drain, so a tick must never touch it (that is what a lease would buy, and
   * it is the complexity this table no longer pays for).
   */
  reclaimOrphaned(): number {
    const res = this.db
      .prepare(
        `UPDATE deletion_jobs
            SET status = 'pending', error = 'reclaimed: previous process died mid-delete',
                updated_at = ?
          WHERE status = 'running'`,
      )
      .run(now());
    return Number(res.changes);
  }

  /**
   * Bounded prune of finished rows — called on the existing 60s tick.
   *
   * Three hard rules (data-governance, 2026-12-08):
   *   1. Bounded batch: `node:sqlite` is synchronous, so one unbounded DELETE over
   *      a large table is a new event-loop block — the very disease this feature
   *      removes, re-entered through another door. LIMIT 500 per call.
   *   2. Index-backed: `(status, updated_at)` serves exactly this WHERE clause
   *      (`idx_deletion_jobs_status_updated`, in SCHEMA_SQL next to the table).
   *   3. `failed` is never pruned: a failed delete is a fact a human must still see.
   */
  pruneDone(olderThanIso: string, limit = 500): number {
    const cap = Math.max(1, Math.min(500, limit));
    const res = this.db
      .prepare(
        `DELETE FROM deletion_jobs
          WHERE id IN (
            SELECT id FROM deletion_jobs
             WHERE status = 'done' AND updated_at < ?
             LIMIT ?
          )`,
      )
      .run(olderThanIso, cap);
    return Number(res.changes);
  }

  /**
   * Explicit retry of a `failed` job: `failed -> pending`, error and finished_at
   * cleared. **Only** `failed` may be requeued (the WHERE clause enforces it), so
   * a retry can never resurrect or double-run a live job.
   *
   * `labels` / `paths` are intentionally untouched: paths were validated at insert
   * time and labels are a write-once snapshot. Re-reading the object's name here
   * would be pointless too — the team/agent row is already gone. `started_at` is
   * also untouched on purpose: it records the **first** claim, not the last.
   */
  requeue(id: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE deletion_jobs
            SET status = 'pending', error = NULL, finished_at = NULL, updated_at = ?
          WHERE id = ? AND status = 'failed'`,
      )
      .run(now(), id);
    return Number(res.changes) === 1;
  }

  /**
   * The team-scoped de-duplication query. Pushed down to SQL so the service does not
   * scan the table itself, and scoped by `orgId` so one org's pending delete can
   * never suppress another org's — nor leak its `paths`.
   */
  findUnfinishedByTeam(orgId: string, teamId: string): DeletionJobRow | undefined {
    const r = this.db
      .prepare(
        `SELECT * FROM deletion_jobs
          WHERE org_id = ? AND team_id = ? AND status IN ('pending', 'running')
          ORDER BY created_at ASC LIMIT 1`,
      )
      .get(orgId, teamId) as Record<string, unknown> | undefined;
    return r ? this._map(r) : undefined;
  }

  /** UI polling list, org-scoped. `statuses` empty/undefined = everything, newest first. */
  list(orgId: string, statuses?: string[], limit = 50): DeletionJobRow[] {
    const cap = Math.max(1, Math.min(200, limit));
    if (!statuses || statuses.length === 0) {
      return (
        this.db
          .prepare('SELECT * FROM deletion_jobs WHERE org_id = ? ORDER BY created_at DESC LIMIT ?')
          .all(orgId, cap) as Record<string, unknown>[]
      ).map(r => this._map(r));
    }
    const placeholders = statuses.map(() => '?').join(',');
    return (
      this.db
        .prepare(
          `SELECT * FROM deletion_jobs WHERE org_id = ? AND status IN (${placeholders})
            ORDER BY created_at DESC LIMIT ?`,
        )
        .all(orgId, ...statuses, cap) as Record<string, unknown>[]
    ).map(r => this._map(r));
  }

  private _map(r: Record<string, unknown>): DeletionJobRow {
    const out: DeletionJobRow = {
      id: r['id'] as string,
      orgId: r['org_id'] as string,
      kind: r['kind'] as string,
      status: r['status'] as string,
      agentIds: arrayFromJson(r['agent_ids'] as string | null),
      humanUserIds: arrayFromJson(r['human_user_ids'] as string | null),
      paths: arrayFromJson(r['paths'] as string | null),
      labels: arrayFromJson(r['labels'] as string | null),
      createdAt: r['created_at'] as string,
      updatedAt: (r['updated_at'] as string | null) ?? (r['created_at'] as string),
    };
    if (r['team_id'] != null) out.teamId = r['team_id'] as string;
    if (r['error'] != null) out.error = r['error'] as string;
    if (r['started_at'] != null) out.startedAt = r['started_at'] as string;
    if (r['finished_at'] != null) out.finishedAt = r['finished_at'] as string;
    return out;
  }
}
