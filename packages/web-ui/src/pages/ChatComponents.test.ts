import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import i18n from '../i18n/index.ts';

// 本套件断言过程行渲染出来的**文案**。文案走 i18n 后，jsdom 里 LanguageDetector
// 会探到 en，断言就会因为语言而不是因为行为变红。钉住语言（同
// src/components/filePreviewHost.test.tsx 先例）。
beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});
afterAll(async () => {
  // i18next 是模块单例，别把语言留给下一个套件。
  await i18n.changeLanguage('zh-CN');
});

// ChatComponents.tsx transitively imports api.ts which reads `window` at module
// load. Provide the properties it needs BEFORE the component module is imported.
// vi.hoisted runs before imports.
//
// 注意：这段桩是**就地补属性**，不是把 window 整个换掉 —— 早期这里是
// `window = { … }` 直接覆盖，服务端渲染（不跑 effect）看不出问题，一旦用
// RTL 做客户端渲染就会炸在 `window.matchMedia is not a function`
// （MarkdownMessage 的窄屏监听要用它）。补全比覆盖更安全。
const _stub = vi.hoisted(() => {
  const win = ((globalThis as unknown as { window?: Record<string, unknown> }).window
    ?? {}) as Record<string, unknown>;
  win['__MARKUS_HUB_BASE_URL__'] = '';
  win['location'] = { origin: 'http://localhost' };
  if (typeof win['innerWidth'] !== 'number') win['innerWidth'] = 1024;
  if (typeof win['matchMedia'] !== 'function') {
    win['matchMedia'] = (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    });
  }
  (globalThis as unknown as { window: unknown }).window = win;
  return true;
});

describe('segmentsToStreamEntries thinking merge', () => {
  it('merges repeated thinking segments into a single thinking row', async () => {
    const { segmentsToStreamEntries } = await import('./ChatComponents.tsx');
    const entries = segmentsToStreamEntries(
      [
        { type: 'text' as const, content: '', thinking: 'first reasoning', createdAt: '2026-08-02T07:04:00.000Z' },
        { type: 'text' as const, content: '', thinking: 'second reasoning', createdAt: '2026-08-02T07:04:01.000Z' },
        { type: 'text' as const, content: 'final answer', createdAt: '2026-08-02T07:04:02.000Z' },
      ],
      'agt_1',
      '2026-08-02T07:04:00.000Z',
    );

    const thinking = entries.filter(e => e.type === 'text' && e.metadata?.isThinking);
    expect(thinking).toHaveLength(1);
    expect(thinking[0]!.content).toBe('first reasoning\n\nsecond reasoning');
    const texts = entries.filter(e => e.type === 'text' && !e.metadata?.isThinking);
    expect(texts.some(e => e.content === 'final answer')).toBe(true);
  });

  it('does not duplicate thinking when body mentions "thinking" mid-sentence', async () => {
    const { segmentsToStreamEntries } = await import('./ChatComponents.tsx');
    const entries = segmentsToStreamEntries(
      [
        { type: 'text' as const, content: 'I was thinking about the response layout', createdAt: '2026-08-02T07:04:00.000Z' },
      ],
      'agt_1',
      '2026-08-02T07:04:00.000Z',
    );

    expect(entries.filter(e => e.type === 'text' && e.metadata?.isThinking)).toHaveLength(0);
    const texts = entries.filter(e => e.type === 'text' && !e.metadata?.isThinking);
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });
});

// ─── Live bubble rendering ────────────────────────────────────────────────────
// Regression guard for "the bubble is empty while the answer streams": live
// `segments` (not just the completed turn) must drive the visible body text.

describe('AgentMessageBody live streaming bubble', () => {
  const render = async (msg: Record<string, unknown>, isStreaming: boolean) => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const React = await import('react');
    const { AgentMessageBody } = await import('./ChatComponents.tsx');
    return renderToStaticMarkup(
      React.createElement(AgentMessageBody, {
        msg: {
          id: 'm', sender: 'agent', time: '',
          rawCreatedAt: '2026-09-11T00:00:00.000Z',
          isStreaming,
          ...msg,
        },
        isStreaming,
        liveActivities: [],
      } as never),
    );
  };

  it('renders answer prose while the turn is still streaming (no tool rows yet)', async () => {
    const html = await render(
      { text: '正在流式输出的回答', segments: [{ type: 'text', content: '正在流式输出的回答' }] },
      true,
    );
    expect(html).toContain('正在流式输出的回答');
    expect(html).not.toContain('activity-text-shimmer');
  });

  it('shows the DSH-style elapsed footer only while streaming', async () => {
    const msg = { text: '正在流式输出的回答', segments: [{ type: 'text', content: '正在流式输出的回答' }] };
    const streaming = await render(msg, true);
    expect(streaming).toContain('data-streaming-status="true"');
    expect(streaming).toContain('text-shimmer-active');

    const settled = await render(msg, false);
    expect(settled).not.toContain('data-streaming-status');
  });

  it('shows the thinking indicator (not a blank bubble) when only reasoning arrived', async () => {
    const html = await render(
      { text: '', segments: [{ type: 'text', content: '', thinking: '内心独白内容' }] },
      true,
    );
    expect(html).toContain('text-shimmer-active');
    // Owner 2026-12-21：折叠行的摘要随流式实时刷新——思考尾部预览出现在
    // 收起行里（不再是纯「思考…」占位）。它仍不是正文：正文区保持为空。
    expect(html).toContain('内心独白内容');
  });

  it('streaming keeps the process row COLLAPSED (in place, between prose blocks)', async () => {
    const html = await render(
      {
        text: '答案',
        segments: [
          { type: 'text', content: '', thinking: '内心独白内容' },
          { type: 'tool', key: 't1', tool: 'shell_execute', status: 'running' },
          { type: 'text', content: '答案' },
        ],
      },
      true,
    );
    // 契约变更（Owner 2026-10-22）：
    //   折叠框的展开状态**只有一个写者：用户**。流式期间不再自动展开。
    //   「输出中」的活性由收起行自己承担（转圈 + 「正在执行 …」文字），
    //   不需要拿「撑开明细」当进度信号。
    //   位置契约不变（Owner 2026-10-21）：过程行仍按原顺序穿插在正文之间。
    expect(html).toContain('data-process-state="running"');
    // 断真实文案而不是 key：i18n 已初始化，断 key 只能证明「没翻译」。
    // Owner 2026-12-21（第二轮）：「行动中」后面跟具体行为（工具名 i18n）。
    expect(html).toContain('行动中 · Shell');
    expect(html).toContain('aria-expanded="false"');
    // 明细（思考正文 / 工具行）默认不在 DOM 里。
    expect(html).not.toContain('内心独白内容');
    // 正文照常显示。
    expect(html).toContain('答案');
  });

  it('折叠行在行动中显示命令具体内容（shell_execute 的 command 首行）', async () => {
    const html = await render(
      {
        text: '答案',
        segments: [
          { type: 'text', content: '', thinking: '先看看目录' },
          {
            type: 'tool', key: 't1', tool: 'shell_execute', status: 'running',
            args: { command: 'cd /Users/liuqian/mycode/markus\ngit status' },
          },
          { type: 'text', content: '答案' },
        ],
      },
      true,
    );
    // 「行动中 · Shell · $ <命令首行>」——具体内容进折叠行（Owner 2026-12-21）。
    expect(html).toContain('行动中 · Shell · $ cd /Users/liuqian/mycode/markus');
  });

  it('streaming process row expands and collapses on user click', async () => {
    const React = await import('react');
    const { render: rtlRender, fireEvent } = await import('@testing-library/react');
    const { AgentMessageBody } = await import('./ChatComponents.tsx');
    const { container } = rtlRender(
      React.createElement(AgentMessageBody, {
        msg: {
          id: 'm', sender: 'agent', time: '',
          rawCreatedAt: '2026-09-11T00:00:00.000Z',
          isStreaming: true,
          text: '答案',
          segments: [
            { type: 'text', content: '', thinking: '内心独白内容' },
            { type: 'tool', key: 't1', tool: 'shell_execute', status: 'running' },
            { type: 'text', content: '答案' },
          ],
        },
        isStreaming: true,
        liveActivities: [],
      } as never),
    );
    const row = () => container.querySelector('[data-process-state]') as HTMLElement;
    // 明细行 = 这段过程里的「思考 / 工具」条目；收起时根本不在 DOM 里。
    const detailRows = () => container.querySelector('[data-process-state] + div');

    expect(row().getAttribute('aria-expanded')).toBe('false');
    expect(detailRows()).toBeNull();

    fireEvent.click(row());
    expect(row().getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('思考中');
    expect(detailRows()).toBeTruthy();

    fireEvent.click(row());
    expect(row().getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('思考中');
    expect(detailRows()).toBeNull();
  });

  it('a finished turn folds the process detail back to prose only', async () => {
    const html = await render(
      {
        text: '答案',
        segments: [
          { type: 'text', content: '', thinking: '内心独白内容' },
          { type: 'tool', key: 't1', tool: 'shell_execute', status: 'success' },
          { type: 'text', content: '答案' },
        ],
      },
      false,
    );
    // 输出结束 = 只显示正文（过程明细收回去，需要时再点开）。
    expect(html).not.toContain('内心独白内容');
    expect(html).toContain('答案');
  });
});

// ─── ProcessRun 折叠行的状态图标 ─────────────────────────────────────────────
// 收起状态下，开头那个小图标是用户唯一的进度线索：还在跑？还是跑完了？
// 两种形态必须**形状不同** —— 只换颜色在 11px 高的一行里等于没换，对色觉障碍
// 用户更是完全无感。

describe('ProcessRunIcon — 两态图标', () => {
  const render = async (state: string) => {
    const { ProcessRunIcon } = await import('./ChatComponents.tsx');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const React = await import('react');
    return renderToStaticMarkup(React.createElement(ProcessRunIcon, { state } as never));
  };

  it('两种状态形状不同（不是只换颜色的同一个图形）', async () => {
    const [running, done] = await Promise.all([render('running'), render('done')]);
    expect(new Set([running, done]).size).toBe(2);
  });

  it('执行中 = 转圈的弧线，走 tick 驱动的 animate-spin（不额外产帧）', async () => {
    const running = await render('running');
    expect(running).toContain('animate-spin');
    expect(running).not.toContain('M20 6.5'); // 不是勾
  });

  it('已完成 = 对勾，且不转（静态图标，不花电）', async () => {
    const done = await render('done');
    expect(done).toContain('M20 6.5');
    expect(done).not.toContain('animate-spin');
  });

  it('工具失败不再有专属的警告图标（老板 2026-09-23 明确要求）', async () => {
    // 状态类型里已经删掉 'error' 了。这里故意硬塞一个进去，钉死「就算有人把它
    // 加回来，也只画勾、绝不画三角」——失败信息改由文字（N 个失败）承载。
    const forced = await render('error');
    const done = await render('done');
    expect(forced).toBe(done);
    // 三角形惊叹号的路径必须彻底消失。
    expect(forced).not.toContain('10.29 3.86');
  });
});

describe('ProcessRun — 折叠行的状态判定', () => {
  const render = async (msg: Record<string, unknown>, isStreaming: boolean) => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const React = await import('react');
    const { AgentMessageBody } = await import('./ChatComponents.tsx');
    return renderToStaticMarkup(
      React.createElement(AgentMessageBody, {
        msg: {
          id: 'm', sender: 'agent', time: '',
          rawCreatedAt: '2026-09-11T00:00:00.000Z',
          isStreaming,
          ...msg,
        },
        isStreaming,
        liveActivities: [],
      } as never),
    );
  };

  const completedTurn = (toolStatus: 'done' | 'running' | 'error') => ({
    text: '答案',
    segments: [
      { type: 'text', content: '', thinking: '想了点什么' },
      { type: 'tool', key: 't1', tool: 'file_edit', status: toolStatus },
      { type: 'text', content: '答案' },
    ],
  });

  it('流式进行中 → running', async () => {
    const html = await render(completedTurn('running'), true);
    expect(html).toContain('data-process-state="running"');
    expect(html).toContain('执行中');
  });

  it('这轮结束后整条时间线折进顶部一行，气泡里不再有过程行', async () => {
    const html = await render(completedTurn('done'), false);
    // 顶部一行在（可点开），过程行已被折走 —— 这正是「降低气泡高度」。
    expect(html).toContain('data-worked-summary="true"');
    expect(html).not.toContain('data-process-state');
    // 最终结论照常显示。
    expect(html).toContain('答案');
    // 跑完了就没理由报警，收起状态里不该出现任何红色。
    expect(html).not.toContain('text-red-');
  });

  it('这轮结束时同样不因为工具有失败而报警 —— 顶部一行照旧是对勾', async () => {
    const html = await render(completedTurn('error'), false);
    expect(html).toContain('data-worked-summary="true"');
    // 失败不再产生警告图标/红色；次数改由文字承载（展开后才看得到）。
    expect(html).not.toContain('10.29 3.86');
    expect(html).not.toContain('text-red-');
  });

  it('「执行中」外层转圈是主题色（Owner 2026-12-22），失败仍不上色', async () => {
    const runningHtml = await render(completedTurn('running'), true);
    expect(runningHtml).toContain('text-brand-400');
    expect(runningHtml).not.toContain('text-red-');
    const doneHtml = await render(completedTurn('done'), false);
    expect(doneHtml).not.toContain('text-brand-400');
  });

  it('还在跑的时候不报错 —— 工具失败后 agent 往往还会重试', async () => {
    const html = await render(
      {
        text: '',
        segments: [
          { type: 'tool', key: 't1', tool: 'file_edit', status: 'error' },
          { type: 'text', content: '', thinking: '换个写法再来' },
        ],
      },
      true,
    );
    expect(html).toContain('data-process-state="running"');
    expect(html).not.toContain('data-process-state="error"');
  });
});

describe('summarizeProcessRun — errorCount', () => {
  const load = async () => (await import('./ChatComponents.tsx')).summarizeProcessRun;
  const entry = (over: Record<string, unknown>) => ({
    id: 'e', sourceType: 'chat', sourceId: '', agentId: 'a', seq: 0,
    type: 'text', content: '', createdAt: '2026-09-19T00:00:00.000Z',
    ...over,
  }) as never;

  it('tool_end success:false 记一次失败', async () => {
    const summarize = await load();
    const s = summarize([entry({ type: 'tool_end', content: 'file_edit', metadata: { success: false } })]);
    expect(s.errorCount).toBe(1);
  });

  it('tool_end success:true 不算失败', async () => {
    const summarize = await load();
    const s = summarize([entry({ type: 'tool_end', content: 'file_edit', metadata: { success: true } })]);
    expect(s.errorCount).toBe(0);
  });

  it('error 行也计入失败次数', async () => {
    const summarize = await load();
    const s = summarize([entry({ type: 'error', content: '连不上模型' })]);
    expect(s.errorCount).toBe(1);
  });

  it('工具失败 + error 行 = 两次，且工具配对不影响 running 判定', async () => {
    const summarize = await load();
    const s = summarize([
      entry({ type: 'tool_start', content: 'shell_execute' }),
      entry({ type: 'tool_end', content: 'shell_execute', metadata: { success: false } }),
      entry({ type: 'error', content: '命令失败' }),
      entry({ type: 'text', content: '换个思路', metadata: { isThinking: true } }),
    ]);
    expect(s.errorCount).toBe(2);
    expect(s.toolCount).toBe(1);
    expect(s.running).toBe(false);
    expect(s.tailIsThinking).toBe(true);
  });
});

// ─── 完成后整体折叠成一行 ─────────────────────────────────────────────────────
// 老板 2026-09-23：「流式输出完成后，非最终结果的正文和思考及工具调用行，整体
// 折叠成一行……顶部有一行，显示已工作 xx 秒，点击可以展开……这样是为了减少气泡
// 的高度。」下面是这条要求的护栏。

describe('lastTextBlockIndex / collapsibleBlockCount — 折叠边界', () => {
  const block = (kind: 'text' | 'process', key: string) => kind === 'text'
    ? { kind, key, entry: { content: 'x' } }
    : {
        kind,
        key,
        // 非空 entries：流式分支靠它把多段过程聚合成一行（空 entries 会被当成「没有过程」）。
        entries: [{ type: 'tool_start', content: 'shell_execute', createdAt: '2026-09-11T00:00:01.000Z' }],
        summary: {},
      };

  it('「最终结果」= 最后一个正文块，不是第一个', async () => {
    const { lastTextBlockIndex } = await import('./ChatComponents.tsx');
    expect(lastTextBlockIndex([
      block('text', 'a'), block('process', 'p'), block('text', 'b'),
    ] as never)).toBe(2);
  });

  it('没有正文块 → -1（无处可折，也不该硬折成空气泡）', async () => {
    const { lastTextBlockIndex } = await import('./ChatComponents.tsx');
    expect(lastTextBlockIndex([block('process', 'p')] as never)).toBe(-1);
  });

  // ── visibleTimelineBlocks：气泡里到底渲染哪些块 ──────────────────────────
  // 老板 2026-10-18 的原始抱怨：「一串工具调用排成一列」。根因是流式期间一块不折，
  // 而 groupProcessRuns 是按**连续**过程段分块的 —— 思考/工具交替几轮就有几行。
  // 下面第一条就是那个回归：流式中 5 段过程 → 只准剩一行过程。

  // 契约变更（Owner 2026-10-21）：「输出中」保持时间线**原顺序** + ProcessRun 层默认展开；
  // 「输出结束」才收回折叠、只留正文。旧契约把所有过程段 flatMap 成一行顶在最上面，
  // 用户因此只看到正文，思考和工具的因果关系被压平。
  //
  // 至于 2026-10-18 的「一串工具调用排成一列」：真实数据里**连续**的过程 entries
  // 已由 `groupProcessRuns` 合成同一个 process 块，只有被正文打断才分块。
  // 所以保留原顺序不会把没有正文穿插的工具链拉成一列 —— 下面第 1 条用真实形态度钉。
  it('流式期间：连续过程段在真实数据里本就是一个块，不会被拉成一列', async () => {
    const { groupProcessRuns, visibleTimelineBlocks } = await import('./ChatComponents.tsx');
    const entries = ['reasoning', 'tool_start', 'reasoning', 'tool_end'].map((t, i) => ({
      type: t, key: `e${i}`, content: '', tool: 'shell_execute', status: 'success',
    }));
    const grouped = groupProcessRuns(entries as never);
    const { blocks: visible } = visibleTimelineBlocks(grouped as never, { isStreaming: true });
    expect(visible.filter(b => b.kind === 'process')).toHaveLength(1);
  });

  it('流式期间：过程与正文交替时保持原顺序（不重排、不合并到顶部）', async () => {
    const { visibleTimelineBlocks } = await import('./ChatComponents.tsx');
    const blocks = [
      block('process', 'p1'), block('text', 'a'), block('process', 'p2'), block('text', 'b'),
    ];
    const { blocks: visible, foldedCount } = visibleTimelineBlocks(blocks as never, { isStreaming: true });
    // 原顺序原样返回 —— 这正是「思考/工具呈现在正文与正文之间」。
    expect(visible.map(b => b.key)).toEqual(['p1', 'a', 'p2', 'b']);
    expect(visible.filter(b => b.kind === 'text')).toHaveLength(2);
    expect(visible.filter(b => b.kind === 'process')).toHaveLength(2);
    // 流式中没有顶部折叠行 —— 不接受把正在发生的内容收走。
    expect(foldedCount).toBe(0);
  });

  it('已完成：只留最终结论及其后的块', async () => {
    const { visibleTimelineBlocks } = await import('./ChatComponents.tsx');
    const blocks = [
      block('process', 'p1'), block('text', 'a'), block('process', 'p2'), block('text', 'b'),
    ];
    const { blocks: visible, foldedCount } = visibleTimelineBlocks(blocks as never, { isStreaming: false });
    expect(visible.map(b => b.key)).toEqual(['b']);
    expect(foldedCount).toBe(3);
  });

  it('已完成后以工具收尾：最终结论不能被折走', async () => {
    const { visibleTimelineBlocks } = await import('./ChatComponents.tsx');
    // 「正文 → 最后又跑了一个工具」：正文是答案，必须留着，尾部过程行也在。
    const blocks = [block('process', 'p1'), block('text', 'a'), block('process', 'p2')];
    expect(visibleTimelineBlocks(blocks as never, { isStreaming: false }).blocks.map(b => b.key))
      .toEqual(['a', 'p2']);
  });

  it('只有一条正文的简单回复不折叠（不给它平白加一行）', async () => {
    const { visibleTimelineBlocks } = await import('./ChatComponents.tsx');
    const blocks = [block('text', 'a')];
    const { blocks: visible, foldedCount } = visibleTimelineBlocks(blocks as never, { isStreaming: false });
    expect(visible).toHaveLength(1);
    expect(foldedCount).toBe(0);
  });

  it('中断/异常结束 → 不折叠，完整展示整个过程', async () => {
    const { visibleTimelineBlocks } = await import('./ChatComponents.tsx');
    const blocks = [
      block('process', 'p1'), block('text', 'a'), block('process', 'p2'), block('text', 'b'),
    ];
    expect(visibleTimelineBlocks(blocks as never, { isStreaming: false, interrupted: true }).blocks)
      .toHaveLength(4);
  });

  it('已完成 + 展开 → 原样返回全部块（点开顶行就是完整时间线）', async () => {
    const { visibleTimelineBlocks } = await import('./ChatComponents.tsx');
    const blocks = [block('process', 'p1'), block('text', 'a'), block('process', 'p2')];
    const expanded = visibleTimelineBlocks(blocks as never, { isStreaming: false, expanded: true });
    expect(expanded.blocks).toHaveLength(3);
    expect(expanded.foldedCount).toBe(0);
    // 关键：展开后顶行不能消失（否则用户回不到收起态）—— 所以 foldableCount 与展开无关。
    // blocks = [p1, a, p2]，最终正文在 index 1 → 可折的是它之前的 1 块（p1）。
    expect(expanded.foldableCount).toBe(1);
  });

  it('流式期间：`expanded` 不影响流式视图（流式已是原顺序，无需展开入口）', async () => {
    const { visibleTimelineBlocks } = await import('./ChatComponents.tsx');
    const blocks = [block('process', 'p1'), block('text', 'a'), block('process', 'p2')];
    const { blocks: visible } = visibleTimelineBlocks(blocks as never, { isStreaming: true, expanded: true });
    // 流式中永远是原顺序（expanded 只对 completed 分支生效）。
    expect(visible.map(b => b.key)).toEqual(['p1', 'a', 'p2']);
  });
});

describe('formatWorkedFor — 「已工作」文案', () => {
  // 回显 key + 参数的假 t：只用来断言「选了哪个分支 / 传了哪些参数」。
  // 真正的「能不能翻译出来」由 test/workedLabelI18n.test.ts 用真实语言包验证 ——
  // 这里若也用假 t 去断言 key，就永远发现不了 key 渲染不出来。
  const t = ((key: string, opts?: Record<string, unknown>) => `${key}|${JSON.stringify(opts ?? {})}`) as never;

  it('不足 1 分钟 → 只写秒，不出现「0 分」', async () => {
    const { formatWorkedFor } = await import('./ChatComponents.tsx');
    const out = formatWorkedFor(45_400, t);
    expect(out).toContain('common:execution.workedForSeconds');
    expect(out).not.toContain('workedForMinutes');
    expect(out).toContain('45');
  });

  it('超过 1 分钟 → 分 + 余秒（「2 分 13 秒」比「2 分钟」说明力强得多）', async () => {
    const { formatWorkedFor } = await import('./ChatComponents.tsx');
    const out = formatWorkedFor(133_000, t);
    expect(out).toContain('common:execution.workedForMinutes');
    expect(out).toContain('"minutes":2');
    expect(out).toContain('"seconds":13');
  });

  it('0 秒 / 不足 1 秒也显示为 1 秒（DSH 同款下限，绝不出现「已工作 0 秒」）', async () => {
    const { formatWorkedFor } = await import('./ChatComponents.tsx');
    for (const ms of [0, 1, 249, 999]) {
      const out = formatWorkedFor(ms, t);
      expect(out).toContain('common:execution.workedForSeconds');
      expect(out).toContain('"seconds":1');
      expect(out).not.toContain('"seconds":0');
    }
  });
});

describe('AgentMessageBody — 顶部一行的展开 / 收起', () => {
  const finishedTurn = {
    text: '最终结论',
    segments: [
      // 中间正文必须是**完整句子**（以句号收尾）：否则会被 healSentenceSplits
      // 判定成「被工具行从中间切开的一句话」而拼进最终结论，夹具就失真了
      // —— 那样「最终结果」会落在 index 0，压根没有可折叠的内容。
      { type: 'text', content: '先说说思路。', createdAt: '2026-09-11T00:00:00.000Z' },
      { type: 'text', content: '', thinking: '内心独白', createdAt: '2026-09-11T00:00:05.000Z' },
      { type: 'tool', key: 't1', tool: 'file_edit', status: 'error', createdAt: '2026-09-11T00:00:10.000Z' },
      { type: 'text', content: '最终结论', createdAt: '2026-09-11T00:00:20.000Z' },
    ],
  };

  const renderBody = async (msg: Record<string, unknown>, isStreaming = false) => {
    const React = await import('react');
    const { render } = await import('@testing-library/react');
    const { AgentMessageBody } = await import('./ChatComponents.tsx');
    return render(
      React.createElement(AgentMessageBody, {
        msg: {
          id: 'm', sender: 'agent', time: '',
          rawCreatedAt: '2026-09-11T00:00:00.000Z',
          isStreaming,
          ...msg,
        },
        isStreaming,
        liveActivities: [],
      } as never),
    );
  };

  it('默认收起：只剩顶部一行 + 最终结论，中间正文/思考/工具全部不见', async () => {
    const { container } = await renderBody(finishedTurn);
    expect(container.querySelector('[data-worked-summary]')).toBeTruthy();
    expect(container.textContent).toContain('最终结论');
    expect(container.textContent).not.toContain('先说说思路');
    expect(container.textContent).not.toContain('内心独白');
  });

  it('点开 → 完整时间线回来（含失败计数），再点 → 收起', async () => {
    const { container } = await renderBody(finishedTurn);
    const { fireEvent } = await import('@testing-library/react');
    const btn = () => container.querySelector('[data-worked-summary]')!;

    expect(btn().getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(btn());
    expect(container.textContent).toContain('先说说思路');
    expect(btn().getAttribute('aria-expanded')).toBe('true');
    // 展开后过程行回来，失败次数写在文字里；但**绝不出现警告三角**。
    expect(container.textContent).toContain('1 个失败');
    expect(container.innerHTML).not.toContain('10.29 3.86');
    // 两级展开：展开顶部行返回的是过程行的**收起态**，思考正文要再点一次过程行
    // 才出来。这里钉死「展开顶部行不等于把所有明细一次性铺满」。
    expect(container.textContent).not.toContain('内心独白');

    fireEvent.click(btn());
    expect(container.textContent).not.toContain('先说说思路');
  });

  it('展开顶部行后，过程历史进入有界滚动区，最终结论留在滚动区外', async () => {
    const { container } = await renderBody(finishedTurn);
    const { fireEvent } = await import('@testing-library/react');
    const btn = () => container.querySelector('[data-worked-summary]')!;

    fireEvent.click(btn());
    const scroller = container.querySelector('.chat-process-scroll');
    expect(scroller).toBeTruthy();
    expect(scroller!.textContent).toContain('先说说思路');
    expect(scroller!.textContent).toContain('1 个失败');
    expect(scroller!.textContent).not.toContain('最终结论');
    expect(container.textContent).toContain('最终结论');

    // 过程行自己的展开内容走同一个有界滚动壳（不是把整条气泡拉长）。
    const process = container.querySelector('[data-process-state]') as HTMLElement;
    fireEvent.click(process);
    expect(process.nextElementSibling?.classList.contains('chat-process-scroll')).toBe(true);
  });

  it('流式进行中不折叠 —— 不把用户正盯着的内容收走', async () => {
    const { container } = await renderBody(finishedTurn, true);
    expect(container.querySelector('[data-worked-summary]')).toBeNull();
    expect(container.textContent).toContain('先说说思路');
  });
});

// ─── W8 / RI-11② — 块 key = entry 身份 ───────────────────────────────────────
//
// 旧契约：块 key 用 entries 数组**下标**派生（`text_${index}` / `proc_${runStart}`）。
// tool_end 中段插入（工具 running→done）或 healSentenceSplits 合并正文时下标平移 →
// ProcessRun 随 key 变化重挂载 → 展开 useState 丢失，用户点开过的过程行在流式中收起。
//
// 新契约：key 从 entry 自身身份派生 —— entry id 锚定「段位置 + 角色」
// （`cseg_${segIdx}${t|k|s|e}`；segments 数组流式期 append-only），跨重建稳定。
// 下面两条守卫各钉一半：① key 派生格式；② 中段插入下身份不变。

describe('groupProcessRuns — 块 key = entry 身份（W8/RI-11）', () => {
  const ts = (n: number) => `2026-12-06T00:00:${String(n).padStart(2, '0')}.000Z`;

  it('text 块 key = text_<entry.id>；process 块 key = proc_<段内首条 entry id>', async () => {
    const { segmentsToStreamEntries, groupProcessRuns } = await import('./ChatComponents.tsx');
    const entries = segmentsToStreamEntries(
      [
        { type: 'text' as const, content: '先看一下。', createdAt: ts(0) },
        { type: 'tool' as const, key: 't1', tool: 'shell_execute', status: 'done' as const, args: {}, result: 'ok', createdAt: ts(1) },
        { type: 'text' as const, content: '看完了。', createdAt: ts(2) },
      ],
      'agt_1',
      ts(0),
    );
    const blocks = groupProcessRuns(entries);
    // done 工具发射 tool_start + tool_end **两条** entry：第二段正文是 entries[3]。
    expect(blocks).toHaveLength(3);
    expect(blocks[0]!.key).toBe(`text_${entries[0]!.id}`);
    expect(blocks[1]!.key).toBe(`proc_${entries[1]!.id}`);
    expect(blocks[2]!.key).toBe(`text_${entries[3]!.id}`);
  });

  it('身份守卫：tool_end 中段插入（running→done）→ 后续全部块身份不变', async () => {
    const { segmentsToStreamEntries, groupProcessRuns } = await import('./ChatComponents.tsx');
    const during = groupProcessRuns(segmentsToStreamEntries(
      [
        { type: 'text' as const, content: '先看一下。', createdAt: ts(0) },
        { type: 'tool' as const, key: 't1', tool: 'shell_execute', status: 'running' as const, args: {}, createdAt: ts(1) },
        { type: 'text' as const, content: '它跑着，我先说明思路。', createdAt: ts(2) },
        { type: 'tool' as const, key: 't2', tool: 'ls', status: 'running' as const, args: {}, createdAt: ts(3) },
      ],
      'agt_1',
      ts(0),
    ));
    const after = groupProcessRuns(segmentsToStreamEntries(
      [
        { type: 'text' as const, content: '先看一下。', createdAt: ts(0) },
        { type: 'tool' as const, key: 't1', tool: 'shell_execute', status: 'done' as const, args: {}, result: 'ok', createdAt: ts(1) },
        { type: 'text' as const, content: '它跑着，我先说明思路。', createdAt: ts(2) },
        { type: 'tool' as const, key: 't2', tool: 'ls', status: 'running' as const, args: {}, createdAt: ts(3) },
      ],
      'agt_1',
      ts(0),
    ));
    // 同一段块序列：tool1 完成只是给第一段插入 tool_end，后续 text/process 块的身份
    // 不得随之下标平移 —— 平移就是 ProcessRun 重挂载丢展开态的那一刻。
    expect(during).toHaveLength(4);
    expect(after.map(b => b.key)).toEqual(during.map(b => b.key));
  });
});
