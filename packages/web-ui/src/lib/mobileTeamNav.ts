/**
 * Mobile Team navigation rules, kept pure so they are testable without a DOM
 * (this package has no jsdom).
 *
 * The Team tab on mobile is a TWO-layer machine driven by the URL hash:
 *   L1 roster  #team
 *   L3 chat    #team/d/<convKey>
 *
 * W32 (Owner 2026-12-07) 删掉了中间的 `#team/t/<teamId>` 团队页（L2）：点 L1 团队行
 * 直接进群聊。因此 `resolveMobileChatBackHash`（当时按“对话所属团队 → 回 L2”算返回
 * 目标）已随 L2 一并删除——同一个 bug 的另一面是：它让 agent 聊天页的返回键落到
 * 团队群聊。现在聊天页的上一层恒为 L1，目标在 `Team.tsx` 里直接就是 `PAGE.TEAM`。
 *
 * `#team/t/<teamId>` 形式仍被接受，但只作为旧链接/历史回退的**重定向输入**
 * （见 Team.tsx 的 W32 重定向 effect），不再有可渲染的页面。
 */

/** The `group:<teamId>` channel key used for team channels (they have no group_chats row). */
export function teamChannelKey(teamId: string): string {
  return `group:${teamId}`;
}
