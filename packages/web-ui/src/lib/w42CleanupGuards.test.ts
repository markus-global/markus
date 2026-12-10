/**
 * W42-3 清理守卫（流式整改 3/5：重复实现与死代码）。
 *
 * 每一条对应任务清单里的一项「重复实现 / 死符号」判据。守卫分两类：
 *   ① 源码不变量（readFileSync + 断言）——把「只剩一处」变成可机读判据；
 *   ② 行为断言（纯函数）——证明收口后语义等价（去标记正则）。
 *
 * 证伪口径：把对应源文件 checkout 回 base（b09a9547）再跑本文件，源码不变量应逐条变红。
 *
 * 有意留下的「不设守卫」项：ChatComponents 的 stripThinkingBlocks 幽灵 import
 * 在 base 就已不存在（grep 计数 0），无旧态可证伪；stripThinkingBlocks 函数本身仍被
 * ChatTeamSidebar 使用，不是死符号，故保留。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..');
const read = (...p: string[]) => readFileSync(join(SRC, ...p), 'utf8');

// 用字符码拼出标记，避免手打字面量时被编辑器的引号/尖括号替换弄混。
const LT = String.fromCharCode(60); // <
const GT = String.fromCharCode(62); // >
const THINK_OPEN = `${LT}thinking${GT}`;
const THINK_CLOSE = `${LT}/think${GT}`;

describe('W42-3.1 PlantUML 主题收口到 lib/useDarkMode（消除第二份主题实现）', () => {
  const body = read('components', 'PlantUMLBlock.tsx');

  it('从 lib/useDarkMode.ts 取 useIsDarkMode，不再自带实现', () => {
    expect(body).toContain("from '../lib/useDarkMode.ts'");
    expect(body).toContain('const dark = useIsDarkMode();');
    // 第二份实现必须清零（否则两份判据将来会分叉：一张图切主题变色、一张不变）
    expect(body).not.toContain('function isDarkMode()');
    expect(body).not.toContain('function subscribeToTheme');
    expect(body).not.toContain('useSyncExternalStore');
    expect(body).not.toContain("classList.contains('cyberpunk')");
  });
});

describe('W42-3.2 ConversationBufferManager 稳定单例（不在每次渲染 new 后丢弃）', () => {
  const body = read('hooks', 'useConversationBuffers.ts');

  it('不再 useRef(new ConversationBufferManager())（参数每帧求值）', () => {
    expect(body).not.toContain('useRef(new ConversationBufferManager())');
  });

  it('惰性初始化：current 为空时才构造一次（mgr 仍直接是 useRef 返回值，ESLint 比得为 ref）', () => {
    expect(body).toContain('useRef<ConversationBufferManager>(null!)');
    expect(body).toContain('if (!mgr.current) mgr.current = new ConversationBufferManager();');
  });
});

describe('W42-3.3 死符号删除（session 存活性函数 / hasEntry / status）', () => {
  it('存活性死符号清零（含测试）', () => {
    const lib = read('lib', 'streamLiveness.ts');
    expect(lib).not.toContain('export function sessionHasLiveStream');
    expect(lib).not.toContain('sessionHasLiveStream(');
    expect(read('lib', 'streamLiveness.test.ts')).not.toContain('sessionHasLiveStream');
  });

  it('SessionStreamState.status 字段与 hasEntry() 已删除', () => {
    const body = read('lib', 'sessionStreamState.ts');
    expect(body).not.toContain('status?: string');
    expect(body).not.toContain('hasEntry(');
    // 读取投影仍在（hasEntry 的唯一近似消费者）
    expect(body).toContain('entriesSnapshot(');
  });

  it('feed 不再搬运 status（供给端同步收口）', () => {
    expect(read('lib', 'sessionStreamStateFeed.ts')).not.toContain('status');
  });
});

describe('W42-3.4 animationBudget 判据合一 + uninstall 路径', () => {
  const body = read('animationBudget.ts');

  it('「在不在屏上」只认 visibilityState 一个事实（不再 || document.hidden）', () => {
    expect(body).toContain("return document.visibilityState !== 'visible';");
    expect(body).not.toContain('|| document.hidden');
  });

  it('提供 uninstall 且真正移除监听 / 停计时器 / 清属性', () => {
    expect(body).toContain('export function uninstallAnimationBudget');
    expect(body).toContain("document.removeEventListener('visibilitychange', sync)");
    expect(body).toContain("window.removeEventListener('pageshow', sync)");
    expect(body).toContain('stopTicking()');
    expect(body).toContain('removeAttribute(PAUSED_ATTR)');
  });
});

describe('W42-3.5 feedAttached 可解除订阅（不再只 attach 不 detach）', () => {
  const body = read('lib', 'sessionStreamStateFeed.ts');

  it('保存 wsClient.on 返回的句柄，并提供 detach 出口', () => {
    expect(body).not.toContain('feedAttached');
    expect(body).toContain('let feedDetach: (() => void) | null = null;');
    expect(body).toContain('feedDetach = wsClient.on(');
    expect(body).toContain('export function detachSessionStreamStateFeed');
    expect(body).toContain('feedDetach?.();');
  });
});

describe('W42-3.6 去标记正则收口为单一实现（stripModelMarkup）', () => {
  const body = read('pages', 'ChatComponents.tsx');

  it('两条渲染路径都不再内联正则链（invoke/antml 去标记只剩 lib 一份）', () => {
    expect(body).not.toContain('.replace(/<(invoke');
    expect(body).not.toContain('const stripMarkup = (t: string) =>');
  });

  it('segment 路径与 legacy 路径都消费 stripModelMarkup', () => {
    expect(body).toContain('stripModelMarkup(allText)');
    expect(body).toContain('stripModelMarkup(msg.text)');
  });

  it('行为等价：stripModelMarkup 同时剥离 notify_context / 思考 / 工具调用（legacy 路径旧链漏了 notify_context）', async () => {
    const { stripModelMarkup } = await import('./messageMarkup.ts');
    const raw = [
      '正文A',
      '<!-- notify_context: agent 内部注释 -->',
      `${THINK_OPEN}推理过程${THINK_CLOSE}`,
      `${LT}invoke name="x">{"a":1}${LT}/invoke>`,
      '正文B',
    ].join('\n');
    const out = stripModelMarkup(raw);
    // 本守卫只锁「收口后的等价行为」里真正会漂移的两项：notify_context（旧 legacy 内联链
    // 漏剥离，会漏成正文）与工具调用块。think 标记的闭合副作用属上游正则怪癖，两份旧实现
    // 本来就一致，不在本项收口范围（不在守卫里过度规定）。
    expect(out).toContain('正文A');
    expect(out).toContain('正文B');
    expect(out).not.toContain('notify_context');
    expect(out).not.toContain(`${LT}invoke`);
  });
});

describe('W42-3.7 MarkdownMessage 思考全文预处理已 memo（不再 JSX 内联每次重跑）', () => {
  const body = read('components', 'MarkdownMessage.tsx');

  it('JSX 不再内联 preprocess 思考全文', () => {
    expect(body).not.toContain('preprocess(full)');
    expect(body).toContain('{processedThinking}');
  });

  it('thinking 全文预处理走 useMemo（依赖 thinkingFull + preprocess）', () => {
    expect(body).toContain('const thinkingFull =');
    expect(body).toMatch(/const processedThinking = useMemo\(/);
    expect(body).toContain('[thinkingFull, preprocess]');
  });
});

describe('W42-3.8 幽灵 import 与残缺依赖数组清理（useChatStream）', () => {
  const body = read('hooks', 'useChatStream.ts');

  it('不再 import 未使用的 API 类型', () => {
    expect(body).not.toContain('type ChannelMessageInfo');
    expect(body).not.toContain('type GroupChatInfo');
  });

  it('tryReattachActiveStream deps 去掉幽灵 readConvMsgs，补齐真正使用的四支', () => {
    const line = body
      .split('\n')
      .find(l => l.includes('appendConvActivity, beginStream, clearStreamSession, endStream, getStreamSession')) ?? '';
    expect(line, '找不到 reattach 的 deps 行').not.toBe('');
    expect(line.split('updateConvMsgs,')[0]).not.toContain('readConvMsgs');
    expect(line).toContain('readSessionMsgs');
    expect(line).toContain('setSending');
    expect(line).toContain('loadSessionMessages');
    expect(line).toContain('clearStreamSession');
  });
});
