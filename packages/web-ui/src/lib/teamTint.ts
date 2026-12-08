/**
 * 展开团队的组底色（W19）：按 teamId 哈希取模，从固定候选色里选一个。
 *
 * 为什么是哈希而不是「按出现顺序分配」：顺序分配会在团队增删、排序变化时
 * 整体重排，同一个团队今天蓝、明天紫，用户记不住。哈希保证 **同一个 teamId
 * 永远是同一个颜色**，跨刷新、跨设备、跨会话都稳定。
 *
 * 只做背景/描边两档低透明度色，选中行仍走主题色（brand），所以组色不会跟
 * 「哪个是当前对话」抢注意力。
 */

export interface TeamTint {
  /** 组容器底色（W47：只染底色，不画描边） */
  backgroundColor: string;
}

/** 候选色：8 个色相，低透明度，深色主题下都能看清分组边界。 */
const TEAM_TINTS: ReadonlyArray<{ bg: string; ring: string }> = [
  { bg: 'rgba(59, 130, 246, 0.10)', ring: 'rgba(59, 130, 246, 0.22)' }, // blue
  { bg: 'rgba(16, 185, 129, 0.10)', ring: 'rgba(16, 185, 129, 0.22)' }, // emerald
  { bg: 'rgba(245, 158, 11, 0.10)', ring: 'rgba(245, 158, 11, 0.22)' }, // amber
  { bg: 'rgba(168, 85, 247, 0.10)', ring: 'rgba(168, 85, 247, 0.22)' }, // purple
  { bg: 'rgba(236, 72, 153, 0.10)', ring: 'rgba(236, 72, 153, 0.22)' }, // pink
  { bg: 'rgba(6, 182, 212, 0.10)', ring: 'rgba(6, 182, 212, 0.22)' },   // cyan
  { bg: 'rgba(132, 204, 22, 0.10)', ring: 'rgba(132, 204, 22, 0.22)' }, // lime
  { bg: 'rgba(249, 115, 22, 0.10)', ring: 'rgba(249, 115, 22, 0.22)' }, // orange
  { bg: 'rgba(239, 68, 68, 0.10)', ring: 'rgba(239, 68, 68, 0.22)' },   // red
  { bg: 'rgba(99, 102, 241, 0.10)', ring: 'rgba(99, 102, 241, 0.22)' }, // indigo
  { bg: 'rgba(20, 184, 166, 0.10)', ring: 'rgba(20, 184, 166, 0.22)' }, // teal
  { bg: 'rgba(217, 70, 239, 0.10)', ring: 'rgba(217, 70, 239, 0.22)' }, // fuchsia
  { bg: 'rgba(234, 179, 8, 0.10)', ring: 'rgba(234, 179, 8, 0.22)' },   // yellow
  { bg: 'rgba(14, 165, 233, 0.10)', ring: 'rgba(14, 165, 233, 0.22)' }, // sky
  { bg: 'rgba(163, 163, 163, 0.10)', ring: 'rgba(163, 163, 163, 0.22)' }, // neutral
];

export const TEAM_TINT_COUNT = TEAM_TINTS.length;

/** 选择器用的实心色块（与组底色同一色相，只是拉高透明度好辨认）。 */
export const TEAM_TINT_OPTIONS: ReadonlyArray<{ index: number; swatch: string }> =
  TEAM_TINTS.map((tint, index) => ({ index, swatch: tint.ring.replace(/0\.22\)$/, '0.9)') }));

/** djb2：稳定、无依赖、对 id 这类短字符串分布够均匀。 */
export function teamTintIndex(teamId: string): number {
  let h = 5381;
  for (let i = 0; i < teamId.length; i += 1) {
    h = (((h << 5) + h) + teamId.charCodeAt(i)) >>> 0;
  }
  return h % TEAM_TINT_COUNT;
}

export function teamTintStyle(teamId: string, overrideIndex?: number | null): TeamTint {
  // 人工指定的主题色优先；越界/未设置 → 回到 teamId 哈希（默认值永远可复原）
  const idx = overrideIndex != null && overrideIndex >= 0 && overrideIndex < TEAM_TINT_COUNT
    ? overrideIndex
    : teamTintIndex(teamId);
  const tint = TEAM_TINTS[idx]!;
  // W47（Owner）：团队组色**只染背景，不画描边**。原来这里还有
  // `boxShadow: inset 0 0 0 1px ${tint.ring}` —— 展开一个团队整块就被框住，
  // 看起来等于「团队有边框」。分组的语义靠底色区分已经足够，
  // 描边只会和选中态（主题色 ring）抢注意力。
  return { backgroundColor: tint.bg };
}
