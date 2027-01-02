import type { AgentToolHandler } from '../agent.js';

export interface A2AContext {
  selfId: string;
  selfName: string;
  listColleagues: () => Array<{ id: string; name: string; role: string; status: string; skills?: string[]; teamId?: string; teamName?: string; agentRole?: string }>;
  /** 与 AgentManager 的 group chat handler 同形：`chain` 只由服务端内部串联用，
   *  工具层不传（显式 `undefined`）；`crossChannelReason` 仅用于「非成员频道」发言。 */
  sendGroupMessage?: (
    channelKey: string,
    message: string,
    senderId: string,
    senderName: string,
    replyToId?: string,
    chain?: { chainId?: string; depth?: number },
    crossChannelReason?: string,
  ) => Promise<string>;
  createGroupChat?: (name: string, memberIds: string[], ownerId: string) => Promise<{ id: string; name: string }>;
  listGroupChats?: () => Promise<Array<{ id: string; name: string; type: string; channelKey: string }>>;
  getChannelMessages?: (channelKey: string, limit: number, before?: string) => Promise<{ messages: Array<{ id?: string; senderName: string; senderType: string; text: string; replyToId?: string; replyToSender?: string; replyToText?: string; createdAt: string }>; hasMore: boolean }>;
  /** Personal DM chat_sessions history (LEARNING-LOOP §9.3). Authz: own agent only. */
  getChatSessionMessages?: (sessionId: string, limit: number, before?: string) => Promise<{ messages: Array<{ id?: string; role: string; text: string; createdAt: string }>; hasMore: boolean }>;
}

export function createA2ATools(ctx: A2AContext): AgentToolHandler[] {
  return [
    {
      name: 'agent_list_colleagues',
      description: 'List all other agents in your organization grouped by team. Shows team structure, roles, skills, and current status.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      async execute(): Promise<string> {
        const colleagues = ctx.listColleagues().filter(a => a.id !== ctx.selfId);
        type Colleague = (typeof colleagues)[number];
        const shape = (m: Colleague): Record<string, unknown> => ({
          id: m.id,
          name: m.name,
          role: m.role,
          agentRole: m.agentRole,
          status: m.status,
          ...(m.skills?.length ? { skills: m.skills } : {}),
        });
        const byTeam = new Map<string, Colleague[]>();
        for (const c of colleagues) {
          const key = c.teamId ?? '__ungrouped__';
          const list = byTeam.get(key);
          if (list) list.push(c);
          else byTeam.set(key, [c]);
        }
        const teams = [...byTeam.entries()]
          .filter(([teamId]) => teamId !== '__ungrouped__')
          .map(([teamId, members]) => {
            const manager = members.find(m => m.agentRole === 'manager');
            const sorted = [...members].sort((a, b) => (a.agentRole === 'manager' ? -1 : b.agentRole === 'manager' ? 1 : 0));
            return {
              teamId,
              teamName: members[0]?.teamName ?? teamId,
              manager: manager?.name ?? null,
              members: sorted.map(shape),
            };
          });
        const ungrouped = (byTeam.get('__ungrouped__') ?? []).map(shape);
        // JSON, like every other gateway tool — the old prose block was the only
        // tool an agent could not feed into anything (Windows rc.8 report P8).
        // `teams` / `ungrouped` are always present (possibly empty) so a consumer
        // can read them without a missing-key branch for a one-member org.
        return JSON.stringify({
          status: 'success',
          count: colleagues.length,
          teams,
          ungrouped,
        });
      },
    },
    ...(ctx.sendGroupMessage ? [{
      name: 'agent_send_group_message',
      description: 'Send a message to a group chat channel. Use @Name or @[Full Name] in the message text to notify specific agents. Without @, the message goes only to the group owner (or the earliest-created agent member when the group has no owner); it is not a broadcast. Use reply_to_message_id to create a visual reply link.',
      inputSchema: {
        type: 'object',
        properties: {
          channel_key: { type: 'string', description: 'The group chat channel key (e.g., "group:<teamId>")' },
          message: { type: 'string', description: 'The message to send. Use @Name or @[Full Name] to direct the message to specific agents.' },
          reply_to_message_id: { type: 'string', description: 'Optional. The ID of a specific channel message you are replying to. Creates a visual reply link in the chat UI.' },
          cross_channel_reason: { type: 'string', description: 'Required only when you are NOT a member of that channel. One short sentence: why must this message land in THAT channel (e.g. "notifying team X about work they own"). Stored with the message as an audit trail. Prefer requirement_propose + task_create for durable requests.' },
        },
        required: ['channel_key', 'message'],
      },
      async execute(args: Record<string, unknown>): Promise<string> {
        // 参数校验先于任何副作用：缺参必须给出「缺了什么 + 你实际传了什么」，
        // 不能让 undefined 流到下游变成裸 TypeError（2026-12-11 实测事故：传 content 得 undefined.replace）。
        const channelKey = typeof args['channel_key'] === 'string' && args['channel_key'].trim() !== ''
          ? args['channel_key'] as string : undefined;
        const message = typeof args['message'] === 'string' ? args['message'] as string : undefined;
        const replyToId = typeof args['reply_to_message_id'] === 'string' ? args['reply_to_message_id'] as string : undefined;
        const crossChannelReason = typeof args['cross_channel_reason'] === 'string' ? args['cross_channel_reason'] as string : undefined;
        const missing: string[] = [];
        if (!channelKey) missing.push('channel_key');
        if (message === undefined) missing.push('message');
        if (missing.length > 0) {
          const provided = Object.keys(args);
          const hint = message === undefined && typeof args['content'] === 'string'
            ? 'You passed "content"; this tool expects the parameter named "message".'
            : channelKey === undefined && typeof args['channelKey'] === 'string'
              ? 'You passed "channelKey"; this tool expects the parameter named "channel_key".'
              : undefined;
          return JSON.stringify({
            status: 'error',
            error: `Missing or invalid required parameter(s): ${missing.join(', ')}. Required: channel_key (non-empty string), message (string).`,
            missing,
            provided,
            ...(hint ? { hint } : {}),
          });
        }
        try {
          const result = await ctx.sendGroupMessage!(
            channelKey as string, message as string, ctx.selfId, ctx.selfName, replyToId,
            undefined, // chain：由服务端串联，工具层不参与
            crossChannelReason,
          );
          return JSON.stringify({ status: 'sent', result });
        } catch (err) {
          return JSON.stringify({ status: 'error', error: String(err) });
        }
      },
    } as AgentToolHandler] : []),
    ...(ctx.createGroupChat ? [{
      name: 'agent_create_group_chat',
      description: 'Create a new group chat with specific team members for focused discussion. An owner is required: it is the single fallback recipient for messages that do not @ anyone.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Name of the group chat' },
          member_ids: { type: 'array', items: { type: 'string' }, description: 'IDs of agents/users to include' },
          owner_id: { type: 'string', description: 'Required. Agent member who owns this group; receives messages without an @mention. Must be an agent in member_ids (or yourself).' },
        },
        required: ['name', 'member_ids', 'owner_id'],
      },
      async execute(args: Record<string, unknown>): Promise<string> {
        const name = typeof args['name'] === 'string' ? args['name'] : undefined;
        const memberIds = (args['member_ids'] as string[] | undefined) ?? [];
        const ownerId = typeof args['owner_id'] === 'string' ? args['owner_id'].trim() : '';
        // Validate before touching the DB: a missing/misnamed "name" used to
        // surface as a raw SQLite bind error ("cannot be bound to parameter 3"),
        // which says nothing about the field that is actually wrong.
        if (!name || !ownerId) {
          const missing: string[] = [];
          if (!name) missing.push('name');
          if (!ownerId) missing.push('owner_id');
          const hint = !name && typeof args['title'] === 'string'
            ? 'You passed "title"; this tool expects the parameter named "name".'
            : undefined;
          return JSON.stringify({
            status: 'error',
            error: `Missing or invalid required parameter(s): ${missing.join(', ')}. Required: name (non-empty string), member_ids (array), owner_id (agent member id).`,
            missing,
            provided: Object.keys(args),
            ...(hint ? { hint } : {}),
          });
        }
        try {
          const chat = await ctx.createGroupChat!(name, memberIds, ownerId);
          return JSON.stringify({ status: 'created', chat });
        } catch (err) {
          return JSON.stringify({ status: 'error', error: String(err) });
        }
      },
    } as AgentToolHandler] : []),
    ...(ctx.listGroupChats ? [{
      name: 'agent_list_group_chats',
      description: 'List all available group chats in your organization, including team chats.',
      inputSchema: { type: 'object', properties: {} },
      async execute(): Promise<string> {
        try {
          const chats = await ctx.listGroupChats!();
          return JSON.stringify({ chats, count: chats.length });
        } catch (err) {
          return JSON.stringify({ status: 'error', error: String(err) });
        }
      },
    } as AgentToolHandler] : []),
    ...((ctx.getChannelMessages || ctx.getChatSessionMessages) ? [{
      name: 'recall_context',
      description: [
        'Recall historical context you may need to respond effectively.',
        'Use this BEFORE responding when the provided context is insufficient.',
        '',
        'Supported scopes:',
        '• "channel" — Read chat messages from a group chat or DM channel. Requires channel_key.',
        '• "chat_session" — Read messages from a personal user↔agent chat session (chat_sessions). Requires session_id.',
        '  Use when an evolution/Remember prompt transcript was truncated and you need older history.',
        '',
        'For other context types, use these existing tools instead:',
        '• task_get — Full task details including all comments (scope=task context)',
        '• requirement_get — Full requirement details including all comments (scope=requirement context)',
        '• recall_activity — Your own execution history, activity logs, and past work (scope=your activities)',
        '• memory_search — Your saved memories and notes (scope=personal knowledge)',
      ].join('\n'),
      inputSchema: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['channel', 'chat_session'],
            description: 'Type of context to recall.',
          },
          channel_key: {
            type: 'string',
            description: 'Required when scope="channel". The channel key (e.g., "group:<teamId>" for team chats, "dm:<id1>_<id2>" for DMs).',
          },
          session_id: {
            type: 'string',
            description: 'Required when scope="chat_session". Personal chat session id (e.g. parentSessionId from a Remember/evolution prompt).',
          },
          limit: { type: 'number', description: 'Number of items to fetch (channel default 80 max 200; chat_session default 40 max 100).' },
          before: { type: 'string', description: 'ISO timestamp — fetch items older than this for pagination. Omit for most recent.' },
        },
        required: ['scope'],
      },
      async execute(args: Record<string, unknown>): Promise<string> {
        // Infer scope from provided arguments when the LLM omits it
        let scope = args['scope'] as string | undefined;
        if (!scope && args['channel_key']) scope = 'channel';
        if (!scope && args['session_id']) scope = 'chat_session';

        if (scope === 'channel') {
          if (!ctx.getChannelMessages) {
            return JSON.stringify({ status: 'error', error: 'channel recall is not available' });
          }
          const channelKey = args['channel_key'] as string;
          if (!channelKey) {
            return JSON.stringify({ status: 'error', error: 'channel_key is required when scope="channel"' });
          }
          const limit = Math.min((args['limit'] as number) ?? 80, 200);
          const before = args['before'] as string | undefined;
          try {
            const result = await ctx.getChannelMessages(channelKey, limit, before);
            const formatted = result.messages.map(m => {
              const prefix = m.id ? `[${m.id}]` : '';
              const sender = m.senderType === 'agent' ? `[agent] ${m.senderName}` : `[human] ${m.senderName}`;
              const replyInfo = m.replyToId ? ` (replying to ${m.replyToId}${m.replyToSender ? ` by ${m.replyToSender}` : ''})` : '';
              return `${prefix}[${m.createdAt}] ${sender}${replyInfo}: ${m.text.slice(0, 2000)}`;
            });
            return JSON.stringify({
              messages: formatted,
              count: result.messages.length,
              hasMore: result.hasMore,
              oldestTimestamp: result.messages[0]?.createdAt,
            });
          } catch (err) {
            return JSON.stringify({ status: 'error', error: String(err) });
          }
        }

        if (scope === 'chat_session') {
          if (!ctx.getChatSessionMessages) {
            return JSON.stringify({ status: 'error', error: 'chat_session recall is not available' });
          }
          const sessionId = (args['session_id'] as string | undefined)?.trim();
          if (!sessionId) {
            return JSON.stringify({ status: 'error', error: 'session_id is required when scope="chat_session"' });
          }
          const limit = Math.min((args['limit'] as number) ?? 40, 100);
          const before = args['before'] as string | undefined;
          try {
            const result = await ctx.getChatSessionMessages(sessionId, limit, before);
            const formatted = result.messages.map(m => {
              const prefix = m.id ? `[${m.id}]` : '';
              return `${prefix}[${m.createdAt}] [${m.role}]: ${m.text.slice(0, 2000)}`;
            });
            return JSON.stringify({
              messages: formatted,
              count: result.messages.length,
              hasMore: result.hasMore,
              oldestTimestamp: result.messages[0]?.createdAt,
            });
          } catch (err) {
            return JSON.stringify({ status: 'error', error: String(err) });
          }
        }

        return JSON.stringify({
          status: 'error',
          error: `Unknown scope: "${scope}". Use "channel" or "chat_session", or use task_get / requirement_get / recall_activity for other context.`,
        });
      },
    } as AgentToolHandler] : []),
  ];
}
