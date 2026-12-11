/**
 * D3 前端收尾守卫：`rejectedMentions` 必须在 Web UI 可见。
 *
 * 背景：后端在 guest 被 @ 时已「拒绝且可解释」（只发理由码，不发句子），但
 * web-ui 曾零消费该字段 —— 后端的不再静默，在界面上又变回静默。
 *
 * 本测试钉三件事（任何一件被悄悄改回去都会红）：
 *  ① 响应带 `rejectedMentions` ⇒ 逐条出提示，含被拒者名字（不聚合、不 dedupe）；
 *  ② 响应不带该字段（DM / 单 agent 降级）⇒ 零提示、不崩；
 *  ③ 三语 locale 的 `page.mentionRejected.{guest,unknown}` 齐全，未知理由码
 *    走 `unknown` 兜底 —— 原始码绝不渲染给用户。
 *
 * 另加两条源码不变量：hook 真的调用了这个构造函数（接线不能被静默删掉），
 * 以及 `MentionRejectReason` 不在 web-ui 侧跨包 import（闭集各写一次）。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import i18next, { type TFunction } from 'i18next';
import { buildMentionRejectedNotices, mentionRejectedText } from './useChatStream.ts';
import zhTeam from '../locales/zh-CN/team.json';
import enTeam from '../locales/en/team.json';
import esTeam from '../locales/es/team.json';

const LOCALES = [
  ['zh-CN', zhTeam],
  ['en', enTeam],
  ['es', esTeam],
] as const;

/** Real i18next instance over the actual dictionaries (not a hand-rolled stub):
 *  a missing key or a broken interpolation must fail here, not in production. */
async function fixedT(lng: string): Promise<TFunction> {
  const instance = i18next.createInstance();
  await instance.init({
    lng,
    fallbackLng: false,
    ns: ['team'],
    defaultNS: 'team',
    resources: Object.fromEntries(LOCALES.map(([code, bundle]) => [code, { team: bundle }])),
    interpolation: { escapeValue: false },
  });
  return instance.getFixedT(lng, 'team') as unknown as TFunction;
}

describe('mentionRejectedText — reason code → localized sentence', () => {
  it('guest → the guest sentence with the name interpolated', async () => {
    const t = await fixedT('zh-CN');
    const text = mentionRejectedText('guest', '访客小助手', t);
    expect(text).toContain('访客小助手');
    expect(text).toContain('访客');
    // Never leak the key itself to the user.
    expect(text).not.toContain('mentionRejected');
  });

  it('an unknown code falls back to the unknown sentence and is never rendered raw', async () => {
    const t = await fixedT('en');
    const text = mentionRejectedText('future_reason_code', 'Guest Bot', t);
    expect(text).toContain('Guest Bot');
    expect(text).not.toContain('future_reason_code');
    expect(text).not.toContain('mentionRejected');
  });

  it('each locale actually translates (not English copied everywhere)', async () => {
    const zh = mentionRejectedText('guest', 'X', await fixedT('zh-CN'));
    const en = mentionRejectedText('guest', 'X', await fixedT('en'));
    const es = mentionRejectedText('guest', 'X', await fixedT('es'));
    expect(zh).not.toBe(en);
    expect(es).not.toBe(en);
    expect(zh).toContain('访客');
    expect(en.toLowerCase()).toContain('guest');
  });
});

describe('buildMentionRejectedNotices — one notice per refusal', () => {
  it('absent field (DM / single-agent) ⇒ zero notices, no crash', async () => {
    const t = await fixedT('zh-CN');
    expect(buildMentionRejectedNotices(undefined, t)).toEqual([]);
    expect(buildMentionRejectedNotices([], t)).toEqual([]);
  });

  it('renders one system bubble per rejected mention, name included', async () => {
    const t = await fixedT('zh-CN');
    const notices = buildMentionRejectedNotices(
      [{ name: '访客甲', reason: 'guest' }, { name: '访客乙', reason: 'guest' }],
      t,
    );
    expect(notices).toHaveLength(2);
    expect(notices[0]!.text).toContain('访客甲');
    expect(notices[1]!.text).toContain('访客乙');
    for (const n of notices) {
      expect(n.sender).toBe('agent');
      expect(n.isError).toBe(true);
      expect(n.agentName).toBeTruthy();
      expect(n.text).not.toContain('mentionRejected');
    }
  });

  it('does not dedupe: the same name refused twice is two separate facts', async () => {
    const t = await fixedT('en');
    const notices = buildMentionRejectedNotices(
      [{ name: 'Guest Bot', reason: 'guest' }, { name: 'Guest Bot', reason: 'guest' }],
      t,
    );
    expect(notices).toHaveLength(2);
    expect(notices[0]!.id).not.toBe(notices[1]!.id);
  });

  it('mixed known/unknown reasons keep order and each gets its own fallback', async () => {
    const t = await fixedT('en');
    const notices = buildMentionRejectedNotices(
      [{ name: 'A', reason: 'guest' }, { name: 'B', reason: 'brand_new_reason' }],
      t,
    );
    expect(notices.map(n => n.text)).toEqual([
      mentionRejectedText('guest', 'A', t),
      mentionRejectedText('unknown-ish', 'B', t),
    ]);
    expect(notices[1]!.text).not.toContain('brand_new_reason');
  });
});

describe('locale coverage + source invariants', () => {
  it('page.mentionRejected.{guest,unknown} exists in all three locales and interpolates {{name}}', () => {
    for (const [code, bundle] of LOCALES) {
      const page = (bundle as { page: Record<string, unknown> }).page;
      const group = page.mentionRejected as Record<string, string> | undefined;
      expect(group, `${code}: team.json page.mentionRejected missing`).toBeTruthy();
      for (const key of ['guest', 'unknown']) {
        expect(group![key], `${code}: page.mentionRejected.${key} missing`).toBeTruthy();
        expect(group![key], `${code}: page.mentionRejected.${key} must interpolate {{name}}`)
          .toContain('{{name}}');
      }
      expect(group!.guest, `${code}: guest and unknown must not be identical`).not.toBe(group!.unknown);
    }
  });

  it('useChatStream wires the builder to the server response (a silent removal would red here)', () => {
    const src = readFileSync(join(__dirname, 'useChatStream.ts'), 'utf8');
    expect(src).toContain('buildMentionRejectedNotices(result.rejectedMentions, t)');
  });

  it('api.ts declares the field and the closed reason set without importing org-manager', () => {
    const src = readFileSync(join(__dirname, '..', 'api.ts'), 'utf8');
    expect(src).toContain("export type MentionRejectReason = 'guest';");
    expect(src).toContain('rejectedMentions?: Array<{ name: string; id?: string; reason: MentionRejectReason }>');
    // 闭集各写一次：跨包 import 后端类型 = 把两个包焊在一起，禁止。
    expect(src).not.toMatch(/from\s+['"][^'"]*org-manager/);
  });
});
