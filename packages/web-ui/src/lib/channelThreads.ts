/**
 * 频道话题折叠（纯函数）。
 *
 * channel_messages 没有独立的「话题/会话」表 —— 回复关系就存在 `reply_to_id` 上。
 * 这里的「话题」= 一条根消息 + 直接/间接回复它的消息。折叠只在**显示层**做分组，
 * 不改数据模型、不新建会话（卡面：复用现有两个端点）。
 *
 * 纪律（与 ROLE「呈现层不该有第二个事实源」一致）：
 *  - **不丢消息**：每条输入消息要么作为根、要么作为（展开后的）回复、要么作为
 *    「根不在本页」的孤儿回复，永远原样可见。折叠只隐藏「根在本页且未展开」的回复，
 *    且根上带 replyCount，展开即回到原顺序。
 *  - **零态噪声**：没有任何回复时，fold 的输出与输入逐条相等（典型数据零行为变化）。
 *  - 纯函数：只吃入参，不读全局、不发请求。
 */

export interface ThreadableMessage {
  id: string;
  replyToId?: string;
}

export interface ChannelThreadIndex {
  /** 回复 id → 解析后的根 id（仅当根在本页）。 */
  rootOfReply: Map<string, string>;
  /** 根 id → 本页内直接/间接回复的 id（保持输入顺序）。 */
  repliesOfRoot: Map<string, string[]>;
}

/** 沿 replyToId 上溯到「本页内、且不再指向本页消息」的那条消息作为根。 */
function resolveRoot(startId: string, byId: Map<string, ThreadableMessage>): string {
  const seen = new Set<string>();
  let cur = startId;
  while (!seen.has(cur)) {
    seen.add(cur);
    const msg = byId.get(cur);
    if (!msg) break;
    const parent = msg.replyToId;
    if (!parent || parent === cur) break; // 无可解析父 → 自己就是根
    if (!byId.has(parent)) break; // 父不在本页 → 自己是根
    cur = parent;
  }
  return cur;
}

export function indexChannelThreads<T extends ThreadableMessage>(messages: T[]): ChannelThreadIndex {
  const byId = new Map<string, ThreadableMessage>();
  for (const m of messages) byId.set(m.id, m);

  const rootOfReply = new Map<string, string>();
  const repliesOfRoot = new Map<string, string[]>();

  for (const m of messages) {
    if (!m.replyToId || m.replyToId === m.id) continue;
    if (!byId.has(m.replyToId)) continue; // 根不在本页 → 孤儿回复，不进索引（保持可见）
    const root = resolveRoot(m.replyToId, byId);
    if (root === m.id) continue; // 自我成环，不折叠
    rootOfReply.set(m.id, root);
    const arr = repliesOfRoot.get(root);
    if (arr) arr.push(m.id);
    else repliesOfRoot.set(root, [m.id]);
  }
  return { rootOfReply, repliesOfRoot };
}

export interface ThreadMeta {
  replyCount: number;
  collapsed: boolean;
}

export interface FoldResult<T> {
  rows: T[];
  threadMeta: Map<string, ThreadMeta>;
}

/**
 * 按折叠状态过滤消息列表。
 * - 折叠中（默认）→ 根保留、其回复移出 rows，但根上带 `{ replyCount, collapsed:true }`。
 * - 展开 → 回复按原始顺序回到 rows，根上带 `{ replyCount, collapsed:false }`。
 * - 孤儿回复（根不在本页）→ 永远保留。
 */
export function foldChannelThreads<T extends ThreadableMessage>(
  messages: T[],
  expandedRootIds: ReadonlySet<string>,
): FoldResult<T> {
  const { rootOfReply, repliesOfRoot } = indexChannelThreads(messages);
  const threadMeta = new Map<string, ThreadMeta>();
  for (const [rootId, replyIds] of repliesOfRoot) {
    threadMeta.set(rootId, { replyCount: replyIds.length, collapsed: !expandedRootIds.has(rootId) });
  }
  const rows: T[] = [];
  for (const m of messages) {
    const root = rootOfReply.get(m.id);
    if (root === undefined) {
      rows.push(m); // 非回复 or 孤儿回复 → 始终可见
      continue;
    }
    if (expandedRootIds.has(root)) rows.push(m); // 已展开 → 可见
    // 折叠 → 跳过（根上已带计数，展开即恢复）
  }
  return { rows, threadMeta };
}
