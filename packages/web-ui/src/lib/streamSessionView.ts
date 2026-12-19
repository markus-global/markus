/**
 * Pure predicates for stream/session-handoff view decisions.
 *
 * `convKey` for direct chats is the agent id and is shared by every session
 * tab. Code deciding whether to move the visible session must therefore read
 * the LIVE buffer-manager view pointer, not a snapshot captured when send()
 * started. `undefined` means the pointer was never pinned — for direct chat
 * that is the new-chat placeholder.
 */

export function viewIsOnStreamSession(
  liveSession: string | undefined,
  resolvedSessionId: string,
  placeholderId: string,
): boolean {
  const live = liveSession ?? placeholderId;
  return live === placeholderId || live === resolvedSessionId;
}

/**
 * Did this stream's optimistic sessionStreamState hint live under the
 * placeholder? `useChatStream` stores it as null before session_start for a
 * new chat, so null MUST count as placeholder too (otherwise that hint is
 * never cleared and the sidebar says "working" forever).
 */
export function optimisticStreamHintWasOnPlaceholder(
  previousStreamSessionId: string | null,
  placeholderId: string,
): boolean {
  return previousStreamSessionId === null || previousStreamSessionId === placeholderId;
}
