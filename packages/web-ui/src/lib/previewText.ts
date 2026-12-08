/**
 * L1 行预览文本的单一出口（W19）。
 *
 * 两个纯函数，全部有单测：
 *  - `stripMarkdownForPreview`：把消息正文里的 markdown 标记去掉，只留可读文字。
 *    L1 是列表不是文档，渲染 MarkdownMessage 会把一行撑成一块；但直接 slice 原文
 *    又会把 `**`、``` 和链接地址漏给用户看。
 *  - `formatL1Stamp`：第一行右侧的时间戳。今天的消息只给时间（时:分），不是今天
 *    的只给日期，跨年才带年份 —— 列表里最常看的是「刚刚 / 今天」，给全量日期是噪音。
 */

/** 去掉 markdown 标记，压成单行纯文本（用于列表预览）。 */
export function stripMarkdownForPreview(md: string): string {
  if (!md) return '';
  let s = md;
  // 围栏代码块：保留内部文本（用户想看的是内容，不是 ``` 和语言名）
  s = s.replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1');
  // 行内代码 / 图片 / 链接
  s = s.replace(/`([^`]+)`/g, '$1');
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  // 标题 / 引用 / 列表 / 分隔线（按行首锚定，避免误删正文里的 - 和 #）
  s = s.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '');
  s = s.replace(/^[ \t]{0,3}>[ \t]?/gm, '');
  s = s.replace(/^[ \t]{0,3}(?:[-*+]|\d+\.)[ \t]+/gm, '');
  s = s.replace(/^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, '');
  // 强调 / 删除线
  s = s.replace(/(\*\*|__)(.*?)\1/g, '$2');
  s = s.replace(/(\*|_)(.*?)\1/g, '$2');
  s = s.replace(/~~(.*?)~~/g, '$1');
  // HTML 标签与表格竖线
  s = s.replace(/<[^>]+>/g, '');
  s = s.replace(/\|/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * L1 第一行右侧的时间戳。
 * 今天 → `HH:mm`；今年内 → `MM-DD`；跨年 → `YYYY-MM-DD`；无值/非法 → `''`。
 */
export function formatL1Stamp(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
  if (sameDay) return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (d.getFullYear() === now.getFullYear()) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
