import { describe, expect, it } from 'vitest';
import { formatL1Stamp, stripMarkdownForPreview } from './previewText.ts';

describe('stripMarkdownForPreview', () => {
  it('去掉强调/代码/标题/列表标记，只留可读文字', () => {
    expect(stripMarkdownForPreview('**加粗** 与 *斜体*')).toBe('加粗 与 斜体');
    expect(stripMarkdownForPreview('## 标题\n正文')).toBe('标题 正文');
    expect(stripMarkdownForPreview('- 第一项\n- 第二项')).toBe('第一项 第二项');
    expect(stripMarkdownForPreview('`code` 片段')).toBe('code 片段');
    expect(stripMarkdownForPreview('> 引用内容')).toBe('引用内容');
  });

  it('链接保留文字、图片保留 alt、代码块保留内容', () => {
    expect(stripMarkdownForPreview('看 [这个链接](https://x.com/a) 吧')).toBe('看 这个链接 吧');
    expect(stripMarkdownForPreview('![架构图](https://x.com/a.png)')).toBe('架构图');
    expect(stripMarkdownForPreview('```ts\nconst a = 1;\n```')).toBe('const a = 1;');
  });

  it('清掉 HTML 标签与表格竖线，压成单行', () => {
    expect(stripMarkdownForPreview('<b>粗</b>\n\n| a | b |')).toBe('粗 a b');
    expect(stripMarkdownForPreview('a\n\n\nb')).toBe('a b');
  });

  it('空输入返回空串', () => {
    expect(stripMarkdownForPreview('')).toBe('');
  });
});

describe('formatL1Stamp', () => {
  // 全部用「本地时间构造」再转 ISO，不用写死 +08:00 的绝对时间戳。
  // formatL1Stamp 输出的是**本地时区**的时分（列表就该显示用户本地时间），
  // 所以断言必须与 runner 时区无关：写死 +08:00 会让同一份测试在 +08 机器上绿、
  // 在 UTC 的 CI runner 上红（得到 01:05）。W44。
  const now = new Date(2026, 11, 7, 17, 30);           // 本地 2026-12-07 17:30
  const at = (y: number, mo: number, d: number, h: number, mi = 0) =>
    new Date(y, mo, d, h, mi).toISOString();

  it('今天的消息只给时间', () => {
    expect(formatL1Stamp(at(2026, 11, 7, 9, 5), now)).toBe('09:05');
  });

  it('今年的往日只给日期，跨年才带年份', () => {
    expect(formatL1Stamp(at(2026, 11, 1, 9, 5), now)).toBe('12-01');
    expect(formatL1Stamp(at(2025, 11, 1, 9, 5), now)).toBe('2025-12-01');
  });

  it('无值或非法值返回空串（行内不留破折号占位）', () => {
    expect(formatL1Stamp(undefined, now)).toBe('');
    expect(formatL1Stamp('not-a-date', now)).toBe('');
  });
});
