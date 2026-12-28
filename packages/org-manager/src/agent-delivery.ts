/**
 * AgentDelivery —— A2A 投递与回复的**唯一**执行点。
 *
 * 规范：`docs/architecture/mailbox-system.md` §11.1.1–§11.1.4。
 *
 * 这套东西存在的理由（2026-10-25 事故）：
 *   一条 A2A 消息曾经有两个可分离的动作 —— 「写进 channel_messages」和「唤醒对方」，
 *   而唤醒上有三重静默丢弃闸（30s per-channel 冷却、全局唤醒配额、链路正则）。
 *   实测：12 条 DM → 12 行记录、**1 次唤醒**、11 次静默丢弃，而发送方的
 *   调用仍返回 `dispatched`。发送方无从知道消息没到，于是重复发送。
 *
 * 本模块把两件事各收敛到一个出口：
 *   · deliver()   —— 消息进入对方 mailbox（唯一投递点；同 channelKey 由 mailbox 合并）
 *
 * 频道里「说话」不在这里：唯一写者是 agent 主动调用的 `agent_send_group_message`
 * （2026-10-25 裁定 + T8：平台不替 agent 决定回不回、回什么）。
 *
 * 不存在"投递了但没唤醒"这种半状态：deliver 只有成功（已入队）或抛错两种结果。
 */

import {
  createLogger,
  agentAddressRef,
  WORK_UNIT_REF,
  taskIdOfWorkUnitRef,
  sessionScopeKeyOfWorkUnitRef,
} from '@markus/shared';

const log = createLogger('agent-delivery');

/** 一条待投递的 A2A 消息。 */
export interface DeliveryRequest {
  orgId: string;
  /** `group:...` —— 同时是持久化频道与合并键。 */
  channelKey: string;
  fromAgentId: string;
  fromAgentName: string;
  content: string;
  /** 接收方（一个或多个）。空数组 = 无接收方，直接视为无需投递。 */
  targetAgentIds: string[];
  /** 群聊 @提及：只有这些名字被直接点名（影响对方是否当"轮到你"处理）。 */
  mentions?: string[];
  /** 引用回复的消息 id（写回时带上）。 */
  replyToMsgId?: string;
  /**
   * 因果链标识：由**最初发起者**生成，跨跳原样传递。
   * 主动开始一段新对话 = 新 chainId；在既有链路里回复 = 沿用原 chainId。
   */
  chainId: string;
  /** 该 chainId 下已发生的跳数（本模块只透传，不解释）。 */
  depth: number;
  /** 该频道正处热链中：仍然投递，只是不延伸自动回复链。 */
  throttled?: boolean;
  /**
   * 这条消息**冲着谁**来的（按 targetAgentId 精确列出：DM 的对端、群聊里被 @ 的人）。
   * 列表内的目标 content 会带一行 `[MENTIONED]`；不在列表内的目标是开放式消息
   * （群发/广播），不预设它是给谁的。
   *
   * 为什么是 id 列表而不是布尔值：群聊里一条消息可以"只点名其中两个人"。
   * 布尔值无法表达这个状态，调用方只能把整批都标成 addressed（围观者也以为自己被点名）
   * 或者都不标（被点名者不知道自己该回）。用列表，含糊状态在类型上无法表达。
   */
  addressedTargetIds?: string[];
  /**
   * D4/T8：这条消息由**频道 owner 兜底**（没有人类 `@`，频道有一个负责人）。
   *
   * 为什么要与 `addressedTargetIds` 分开而不是复用它：两者对 agent 说的不是同一句话。
   * `[MENTIONED]` = 「有人直接点了你的名」；owner 的情况恰恰相反 —— **没人点名**，
   * 是「这个频道归你」。复用会让 agent 读到一句假话（「X @mentioned you」），
   * 而模型的行为正是由这句话决定的。所以标记位分开，文案分开，`extra` 里也分开。
   *
   * 与 `addressedTargetIds` 一样是**提示位**：只影响收件人读到的内容，不改变投递本身。
   */
  ownerTargetIds?: string[];
  /**
   * 无 owner 的群：由「最早创建的 agent 成员」兜底时，这个 id 会在这里。
   * 与 ownerTargetIds 分开，因为「你是负责人」和「没有负责人，按创建时间轮到你」
   * 是两句话；收件人不能读到前提错误的 prompt。
   */
  fallbackTargetIds?: string[];
  /**
   * 消息来源：哪些是「人」而不是同事。
   * 这不是装饰——群聊里一条人类消息如果被当成 A2A 消息处理，agent 会读到
   * “humans do NOT see this conversation”并误判语境；回复也不会被人类看到。
   */
  origin?: 'agent' | 'human';
}

export interface DeliveryOutcome {
  deliveryId: string;
  /**
   * · `queued` —— 已至少进入一个收件人的 mailbox（具体是否与既有 item 合并由
   *   mailbox 决定，§14）。
   * · `undelivered` —— **一个都没送到**（收件人不在花名册 / 全部被跳过）。
   *
   * 这个第三态是给**发送方**看的：旧实现对外只有 queued / 抛错两种口径，而内部
   * 目标取不到时只 `log.warn + continue`，于是调用方拿到 `queued` 却永远不会有人
   * 处理。那正是本 PR 要消灭的那类缺陷——**平台在系统性地误导它的调用方**。
   */
  state: 'queued' | 'undelivered';
  /** 实际投递到的 agent（不存在的 agent 会被跳过并记录）。 */
  deliveredTo: string[];
  chainId: string;
  depth: number;
}

/** 最小依赖面：便于单测与替换。 */
export interface DeliveryDeps {
  /** 取出 agent；返回 undefined 表示不在本进程/不存在。 */
  getAgent: (agentId: string) => {
    config?: { name?: string };
    enqueueToMailbox: (
      sourceType: string,
      payload: { summary: string; content: string; extra?: Record<string, unknown> },
      options?: {
        metadata?: Record<string, unknown>;
        /** 第六刀 C2：投递来源（from / messageId），由 mailbox 在唯一装配点长成信封。 */
        origin?: { from: unknown; messageId?: string; externalThreadRef?: string | null; subject?: string };
        intent?: 'deliver' | 'trigger_execution' | 'action_required';
        round?: number;
        /**
         * C8-A：这条 item 属于哪个 WorkUnit（结构事实）。
         *
         * 必须能穿到这里：内存里的 item 若不带身份，调度期的实体键（`workunit` 维度）
         * 与会话锁都会退化成 `system:` 全局单键 —— DB 列补不了内存（C10-0B 已把那个
         * “事后补列”的写者删除：身份只有一个建造点，就是入队时）。
         */
        workUnitRef?: string | null;
        runtime?: { responsePromise?: { resolve: (v: string) => void; reject: (r: unknown) => void } };
      },
    ) => unknown;
  } | undefined;
  /**
   * 第七刀 C7-A：WorkUnit 的唯一业务入口（§16：一次 A2A 投递 = 一个 WU）。
   *
   * 必填而非可选：`workUnits?:` 会让「没有 WU 服务」和「忘了装配」在类型上无法区分，
   * 整条链路静默跳过且没人发现。真的没有 WU 的装配路径显式传 `NULL_WORK_UNITS`。
   *
   * `transition` 是**装配处**包好 `WorkUnitService.tryTransition()` 的版本（业务路径
   * 用的那个：非矩阵失败记事件、不打断投递；矩阵错误照样抛）—— 端口只声明「迁移」
   * 这件事，不声明「怎么处理失败」，那是 service 的职责。
   */
  workUnits: {
    ensure(seed: {
      ref: string;
      agentId: string;
      contextRef?: string | null;
      taskId?: string | null;
      /**
       * C7-B：发送方本轮父 WU 的 ref。一次 A2A 投递就是「某个回合里发出的一次
       * 委派」，父只能是那个回合的 WU；ref → id 的解析归 `WorkUnitService.ensure()`。
       */
      parentRef?: string | null;
    }): { status: string } | null;
    /**
     * C7-B：读「发送方**本轮**跑在哪条 WU 上」。
     *
     * 名字里的 turn 是约束：只读该 agent 内存中由 `onFocusChanged` 设置的回合 ref，
     * 禁止用库查询实现。必填而非可选：`NULL_WORK_UNITS` 让它显式返回 null。
     */
    turnWorkUnitRef(agentId: string): string | null;
    transition(ref: string, to: string, opts?: { reason?: string | null }): unknown;
  };
}

/**
 * 具名空实现：这条装配路径确实没有 WU 服务（CLI 无 storage、单测直接构造）。
 *
 * 用显式对象而不是 `undefined`，是让「这里没有 WU」成为装配处一个**看得见**的决定，
 * 而不是一个悄悄成立的可选性。
 */
export const NULL_WORK_UNITS: DeliveryDeps['workUnits'] = {
  ensure: () => null,
  turnWorkUnitRef: () => null,
  transition: () => undefined,
};

let deliverySeq = 0;

/**
 * 自反馈环的两道闸（2026-12-11 事故：7 分钟 71 条重复评论、同一毫秒 3 条同源投递）。
 *
 * 事故形态：agent 在群里发言 → @到别人 → 对方被唤醒 → 回复又 @回来 → ……整条链
 * 没有任何终止条件；`chainId` / `depth` 只是透传，没人看。于是「一条消息」可以
 * 无限繁殖，每次唤醒都写一条评论，评论再触发下一条唤醒。
 *
 * 闸一：链深度上限。超过即不再投递（记 warn，含 chainId/depth/channelKey）。
 * 闸二：同源同内容短窗去重。同一个 (目标, 发送者, 频道, 正文) 在窗口内重复入队
 *       只放第一次 —— 事故里三条同毫秒投递就是这条闸缺失的直接证据。
 *
 * 两道闸都**不丢真消息**：不同正文、不同目标、深度内的投递一律照旧。
 */
const MAX_DELIVERY_CHAIN_DEPTH = 6;
const DUPLICATE_DELIVERY_WINDOW_MS = 5_000;

function contentFingerprint(content: string): string {
  // 轻量指纹：长度 + 分段字符和。不需要密码学强度，只需要「同文同指纹」。
  let sum = 0;
  for (let i = 0; i < content.length; i++) sum = (sum * 31 + content.charCodeAt(i)) % 0x7fffffff;
  return `${content.length}:${sum}`;
}

export class AgentDelivery {
  /**
   * 实例级去重窗口：key = target|from|channel|正文指纹 → 最近一次入队时刻（ms）。
   *
   * 放实例而不是模块，是因为模块级窗口会跨用例、跨 org 实例共享状态
   * （实测：13 个既有用例被吞掉投递）。一个投递器只服务一个装配点，天然隔离。
   */
  private readonly recentDeliveries = new Map<string, number>();

  constructor(private readonly deps: DeliveryDeps) {}

  private isDuplicateDelivery(key: string, nowMs: number): boolean {
    for (const [k, ts] of this.recentDeliveries) {
      if (nowMs - ts > DUPLICATE_DELIVERY_WINDOW_MS) this.recentDeliveries.delete(k);
    }
    const prev = this.recentDeliveries.get(key);
    this.recentDeliveries.set(key, nowMs);
    return prev !== undefined && nowMs - prev <= DUPLICATE_DELIVERY_WINDOW_MS;
  }

  /**
   * 投递一条 A2A 消息。**这是全平台唯一允许把消息交给另一个 agent 的地方。**
   *
   * 不做任何时间窗/配额判断：命中限流只影响 `throttled` 这个提示位，消息照常入队。
   * 「不发」这件事在这里根本无法表达 —— 要么入队，要么目标 agent 不存在（记录并跳过）。
   */
  deliver(req: DeliveryRequest): DeliveryOutcome {
    const deliveryId = `dlv_${Date.now().toString(36)}_${(++deliverySeq).toString(36)}`;
    const deliveredTo: string[] = [];

    for (const targetId of req.targetAgentIds) {
      if (targetId === req.fromAgentId) continue;
      const agent = this.deps.getAgent(targetId);
      if (!agent) {
        log.warn('A2A delivery skipped — target agent not available', {
          deliveryId, targetId, channelKey: req.channelKey, from: req.fromAgentId,
        });
        continue;
      }
      // ── 闸一：链深度上限（自反馈环的唯一终止点）────────────────────────────
      // `depth` 由入口逐跳 +1（api-server `chainDepth = (chain?.depth ?? 0) + 1`），
      // 过去只透传、没人判，于是「A @ B → B @ A」可以无限转。
      if (req.depth > MAX_DELIVERY_CHAIN_DEPTH) {
        log.warn('A2A delivery dropped — chain depth cap reached', {
          deliveryId, targetId, chainId: req.chainId, depth: req.depth,
          cap: MAX_DELIVERY_CHAIN_DEPTH, channelKey: req.channelKey, from: req.fromAgentId,
        });
        continue;
      }
      // ── 闸二：同源同内容短窗去重 ──────────────────────────────────────────
      // 事故现场：同一毫秒内 3 条同源投递（06:26:17.637/.638/.639）。
      // 只挡「同一个目标 + 同一个发送者 + 同一个频道 + 同一段正文」的重复，
      // 不同正文/不同目标一律照旧，绝不吞真消息。
      // 去重键含**来源**（human/agent）：同一段文字由人发出和由同事发出是两条不同的
      // 消息，折叠它们会吞掉真消息（既有测试 "origin 决定来源标记" 正是这个形状）。
      const dedupKey = `${targetId}|${req.fromAgentId}|${req.origin ?? '-'}|${req.channelKey}|${contentFingerprint(req.content)}`;
      if (this.isDuplicateDelivery(dedupKey, Date.now())) {
        log.warn('A2A delivery suppressed — identical message already queued in window', {
          deliveryId, targetId, channelKey: req.channelKey, from: req.fromAgentId,
          windowMs: DUPLICATE_DELIVERY_WINDOW_MS,
        });
        continue;
      }
      try {
        // 「我是否被点名 / 是否是这个频道的 owner」在这里唯一决定，
        // 调用方无需（也无法）自己拼标记。
        const isAddressed = req.addressedTargetIds?.includes(targetId) ?? false;
        // D4/T8：owner 兜底与「被点名」是两句话，不能复用同一个标记（见字段注释）。
        const isChannelOwner = req.ownerTargetIds?.includes(targetId) ?? false;
        const isChannelFallback = req.fallbackTargetIds?.includes(targetId) ?? false;
        // 「还有谁也 @ 了」——收件方据此决定「必须我干」还是「谁先接谁干」。
        //
        // 只给**数量**，不给名单：数量是决策相关的部分；名单会让这行无限变长，
        // 也会把无关 agent 的身份泄露给第三方。
        //
        // 缓存友好：模板恒定，只有末尾的数字变化。前缀
        // `[MENTIONED] This message is addressed to you (` 对所有收件人、所有消息
        // 都相同，所以 prompt cache 的公共前缀不受影响；只给一个人时也照样输出
        // `Others also addressed: 0`，**不省略**——两种形状会让前缀分叉，
        // 那才是缓存最怕的。
        const addressedCount = req.addressedTargetIds?.length ?? 0;
        const othersAddressed = Math.max(0, addressedCount - 1);

        // ── C8-A：这条 A2A 属于**哪件事**（实体），不是「这次怎么送到的」 ──
        //
        // 旧写法 `a2a:<channelKey>:<deliveryId>` 把投递 id 编进了身份，于是同一件事
        // 连发三条必然产出三个 WU，下游再按 WU 派生会话 → 三个会话、三份互不可见的
        // 上下文。这正是本卡要根除的症状，所以身份改成实体键：
        //
        //   · 发送方本轮 WU 属于某个任务  → `task:<taskId>`（A2A 讨论的就是那个任务）
        //   · 否则                        → `channel:<channelKey>`（一段对话本身即实体）
        //
        // 父 WU 只从**回合状态**读（`turnWorkUnitRef`，内存、非查库），不从载荷推断。
        const units = this.deps.workUnits;
        const parentRef = units.turnWorkUnitRef(req.fromAgentId);
        const parentTaskId = taskIdOfWorkUnitRef(parentRef);
        const entityKey = parentTaskId ? `task:${parentTaskId}` : `channel:${req.channelKey}`;
        const entityRef = WORK_UNIT_REF.a2a(entityKey);
        // 这一轮的**会话作用域键**同样由实体派生 —— 这就是「三条消息一个会话」的机制。
        // 它经 `sessionHint{role:'channel', key}` 由 `channelMemorySessionId()` 变成记忆
        // 会话 id；拿不到派生值时退回频道（与旧行为一致），绝不静默换成一个新会话。
        const entitySessionKey = sessionScopeKeyOfWorkUnitRef(entityRef) ?? req.channelKey;

        // 顺序不可反：**先建实体（ensure），再入队并带上引用**。
        // 入队那一刻 item 就得带着真实身份，否则内存里的 item 到处理时仍无 WU,
        // 实体键与会话锁都会退化成 `system:` 全局单键。失败（无 WU repo）时显式 null。
        // C10-0B：这段顺序就是全仓的范本 —— 任务执行链原先反着来（先入队、
        // 再由第二个写者补 DB 列），于是台账与库分成两套真相。
        const wu = units.ensure({
          ref: entityRef,
          agentId: req.fromAgentId,
          contextRef: req.channelKey,
          parentRef,
        });

        // 类型名与内容对齐（2026-12-11）：T12 删掉 A2A 之后，这些投递的实质是
        // 「有人在群里 @ 了你」，不是「agent 之间的 A2A 协议消息」。旧写死
        // 'a2a_message' 让同一条消息两个名字（summary 写 `@mention from X`，
        // 类型写 a2a_message），运维看到的「Processing a2a_message」就是这么来的。
        agent.enqueueToMailbox(req.mentions?.length ? 'mention' : 'a2a_message', {
          summary: req.mentions?.length
            ? `@mention from ${req.fromAgentName}`
            : `A2A message from ${req.fromAgentName}`,
          content:
            (isAddressed
              ? `[MENTIONED] This message is addressed to you (${req.fromAgentName} sent it to you directly or @mentioned you). Others also addressed: ${othersAddressed}.\n\n`
              : isChannelOwner
                // 没人点名，义务来自「这个频道归你」。文案刻意与 [MENTIONED] 分开：
                // 告诉模型「有人 @ 了你」而实际没人点名，是让模型按错误前提行动。
                ? `[CHANNEL OWNER] You are the owner of this channel and no one was @mentioned, so this message waits on you. Others also addressed: ${othersAddressed}.\n\n`
                : isChannelFallback
                  ? `[CHANNEL FALLBACK] This channel has no owner and no one was @mentioned. You are the earliest-created agent member, so this message waits on you. Others also addressed: ${othersAddressed}.\n\n`
                  : '')
            + (req.origin === 'human'
              ? `[FROM HUMAN] ${req.fromAgentName} is a human user, not an agent — humans can see this channel.\n\n`
              : '[FROM AGENT] The sender is a fellow agent; no human is waiting on this.\n\n')
            + req.content,
          extra: {
            senderId: req.fromAgentId,
            senderName: req.fromAgentName,
            channelKey: req.channelKey,
            // Session identity, stated explicitly: an A2A message belongs to its
            // channel conversation, not to whatever session the target happens to
            // be in. Without this the turn falls back to the recipient's current
            // session and channel/private context bleed into each other.
            // C8-A：会话身份由**实体**派生（`sessionScopeKeyOfWorkUnitRef`），不再是频道。
            // 同一任务的第三条消息拿到的 key 与前两条相同 → 同一个记忆会话。
            sessionHint: { kind: 'system', role: 'channel', key: entitySessionKey },
            waitForReply: false,
            // 因果链：由最初发起者生成，跨跳原样传递（§11.1.3）
            chainId: req.chainId,
            chainDepth: req.depth,
            ...(req.mentions?.length ? { directMention: true, mentions: req.mentions } : {}),
            // D4/T8：义务来源「频道 owner 兜底」也落到 extra —— 下游（会话/审计）
            // 要能区分「有人点名」和「没人点名但频道归你」，两者的义务来源不同。
            ...(isChannelOwner ? { channelOwner: true } : {}),
            ...(isChannelFallback ? { channelFallback: true } : {}),
            ...(req.replyToMsgId ? { replyToMsgId: req.replyToMsgId } : {}),
            ...(req.throttled ? { throttled: true } : {}),
          },
        }, {
          // C8-A：身份随消息一起落地（内存 + DB 同源）。`mailbox_items.work_unit_ref`
          // 这一列的唯一写者就是入队本身；内存与 DB 在同一个装配点写同一个值。
          workUnitRef: wu ? entityRef : null,
          metadata: {
            senderId: req.fromAgentId,
            senderName: req.fromAgentName,
            senderRole: 'agent',
          },
          // 第六刀 C2（§2.3 投递点 3）：A2A 唯一出口交出信封的“谁发的”。
          // `messageId` 用本次投递 id：同一 chainId 下同一跳的两条**不同**消息都是合法消息，
          // 按 chainId/深度去重会静默吞掉真消息；而 IM/邮件入口用的是对方给的 native id。
          origin: {
            from: agentAddressRef(req.fromAgentId),
            messageId: deliveryId,
            externalThreadRef: req.chainId,
          },
        });
        // ── C7-A / C8-A：一条**活** = 一个 WorkUnit（state-machines §16）──
        // WU 由**发送方**拥有：`deliver()` 是发送方的动作，所以 `agent_id` 记发送方
        // （干活的那个），不是接收方。一次投递给 N 个接收方 → N 个 item 共享同一个
        // ref，这是定义不是缺陷（它们确实是同一条活产出的 N 份投递）。
        //
        // C8-A 的改动只有一处、在身份上：ref 由 `a2a:<channelKey>:<deliveryId>` 改成
        // `a2a:<entityKey>`（见上方 entityKey 的推导）。实体已由 `ensure` 在入队前建好，
        // 引用随入队写入（C10-0B：删除此处的事后补列调用 —— 它只能改 DB，
        // 而内存里的 item 早在 enqueue 时就拿到了同一个 ref）。
        // 投递已入队 = 这条活不再在跑 → `running → idle`，留痕在 `status_transitions`
        // （`entity_type='work_unit'`）：不留痕的话「它什么时候停的」只能靠猜。
        // 只在 `running` 上迁：重投同一跳会命中既有 `idle` 行（idle→idle 不在矩阵里）。
        if (wu?.status === 'running') {
          units.transition(entityRef, 'idle', { reason: 'a2a_delivery_enqueued' });
        }
        deliveredTo.push(targetId);
      } catch (err) {
        // 投递失败必须可见：不吞。调用方据此决定是否重试。
        log.error('A2A delivery failed — enqueue threw', {
          deliveryId, targetId, channelKey: req.channelKey, from: req.fromAgentId, error: String(err),
        });
        throw err;
      }
    }

    log.info('A2A delivered to mailbox', {
      deliveryId, channelKey: req.channelKey, from: req.fromAgentId,
      deliveredTo, chainId: req.chainId, depth: req.depth,
      mentionCount: req.mentions?.length ?? 0, throttled: !!req.throttled,
    });

    return {
      deliveryId,
      // 一个都没送到就不是 queued —— 让调用方能区分「已入队」与「根本没送到」。
      state: deliveredTo.length === 0 ? ('undelivered' as const) : ('queued' as const),
      deliveredTo, chainId: req.chainId, depth: req.depth,
    };
  }
}

/** 新链：由发起者生成一个 id（仅此一处生成，回复必须沿用传入的 chainId）。 */
export function newChainId(): string {
  return `chain_${Date.now().toString(36)}_${(++deliverySeq).toString(36)}`;
}
