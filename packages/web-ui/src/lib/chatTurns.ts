/**
 * chatTurns — 把聊天消息切成「轮次」（一轮 = 一条用户消息 + 其后的 agent 回复）。
 *
 * 用途：聊天区左侧的轮次导航轨（components/TurnRail.tsx）—— 显示当前在看第几轮、
 * 点击跳转、悬停看这一轮的提问与回答前缀（用户问题一行、回答三行）。
 *
 * 唯一口径：**轮次边界 = `sender === 'user'`**。没有用户消息的 agent 主动消息
 * （欢迎语 / 通知）自成一轮，question 为空。纯函数、DOM-free，便于单测。
 */

export interface TurnSourceMessage {
  id: string;
  sender: string;
  text?: string;
}

export interface ChatTurn {
  /** 0-based，按会话顺序（= 显示顺序）。 */
  index: number;
  /** 左轨刻度的身份 + 跳转锚点：该轮用户消息 id（无用户消息时取首条消息 id）。 */
  anchorMessageId: string;
  /** 用户问题的单行前缀（'' = 无用户消息）。 */
  question: string;
  /** agent 回复的前缀（单行化；界面用 line-clamp-3 截成三行；'' = 尚未回复）。 */
  answer: string;
  /** 该轮在消息数组中的起止下标（含），供虚拟表定位。 */
  startIndex: number;
  endIndex: number;
}

/** 问题前缀上限（一行大约 30+ 个中文字；超出截断加省略号）。 */
export const TURN_QUESTION_MAX = 120;
/** 回答前缀上限（三行 × 约 22 个中文字 + 余量；界面再 clamp 到三行）。 */
export const TURN_ANSWER_MAX = 320;

/** 压成单行并截断（连续空白 → 一个空格）。 */
export function oneLinePrefix(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return flat.slice(0, max).trimEnd() + '…';
}

export function buildChatTurns(messages: readonly TurnSourceMessage[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  let cur: {
    anchor: string;
    start: number;
    end: number;
    question: string;
    answers: string[];
  } | null = null;

  const flush = () => {
    if (!cur) return;
    turns.push({
      index: turns.length,
      anchorMessageId: cur.anchor,
      question: cur.question,
      answer: oneLinePrefix(cur.answers.join('\n'), TURN_ANSWER_MAX),
      startIndex: cur.start,
      endIndex: cur.end,
    });
    cur = null;
  };

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    const text = (m.text ?? '').trim();
    if (m.sender === 'user') {
      flush();
      cur = {
        anchor: m.id,
        start: i,
        end: i,
        question: oneLinePrefix(text, TURN_QUESTION_MAX),
        answers: [],
      };
      continue;
    }
    if (!cur) {
      cur = { anchor: m.id, start: i, end: i, question: '', answers: [] };
    }
    cur.end = i;
    if (text) cur.answers.push(text);
  }
  flush();
  return turns;
}

/**
 * 消息下标 → 轮次下标（落到覆盖它的那一轮）。越界取首/尾；空数组 → -1。
 * 轮次区间连续且按 startIndex 升序，二分即可。
 */
export function turnIndexForMessage(turns: readonly ChatTurn[], messageIndex: number): number {
  if (turns.length === 0) return -1;
  let lo = 0;
  let hi = turns.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = turns[mid]!;
    if (messageIndex < t.startIndex) hi = mid - 1;
    else if (messageIndex > t.endIndex) lo = mid + 1;
    else return t.index;
  }
  return messageIndex < turns[0]!.startIndex ? 0 : turns.length - 1;
}
