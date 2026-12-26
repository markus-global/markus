/**
 * The **notification vocabulary** — the words a notification is made of, and the
 * one place they are written.
 *
 * Why this exists (2026-10-16): the same notification reached two renderers and
 * only one of them could translate it.
 *   · the in-app bell read the producer's structured `metadata.i18n`
 *     (`titleKey` + params) and rendered `任务已完成：…`;
 *   · the outbound dispatcher ignored that metadata and sent the raw `title`
 *     field — the English string the producer had to bake in as a fallback — to
 *     Feishu. So one decision read `Task completed: …` in the chat app and
 *     `任务已完成：…` in the product.
 *
 * Neither surface owned the wording: the producer wrote English, the bell read a
 * locale file, the dispatcher copied whatever it was handed. This module gives the
 * vocabulary **one writer**, so every surface renders the same sentence in the
 * same language — and a new locale is one entry here, not an edit in every gate.
 *
 * Consumers:
 *   · `comms/gateway/dispatcher` — localizes a notification on its way to a chat
 *     app, from the same `metadata.i18n` the bell uses;
 *   · `web-ui` — reads its own copy from the locale JSON files. The browser bundle
 *     cannot import this package (see `web-ui/src/constants/providers.ts`), so
 *     there are physically two copies and they are kept in step by
 *     `comms/test/notification-vocabulary-parity.test.ts`, which fails naming the
 *     key, the language and both strings when they drift.
 *     {@link notificationResources} exists for that guard (and for any future
 *     non-browser consumer), not for a runtime merge.
 */
import { normalizeLanguage } from './locale.js';

/** The structured i18n metadata a producer attaches to a notification. */
export interface NotificationI18n {
  titleKey?: string;
  titleParams?: Record<string, unknown>;
  bodyKey?: string;
  bodyParams?: Record<string, unknown>;
}

/**
 * Read the structured i18n metadata off a notification's `metadata`, if present.
 * Tolerant by design: older records carry none, and a malformed one must never
 * break rendering (callers fall back to the raw text).
 */
export function readNotificationI18n(metadata?: Record<string, unknown>): NotificationI18n | undefined {
  const raw = metadata?.['i18n'];
  if (!raw || typeof raw !== 'object') return undefined;
  const m = raw as Record<string, unknown>;
  const meta: NotificationI18n = {};
  if (typeof m['titleKey'] === 'string') meta.titleKey = m['titleKey'];
  if (typeof m['bodyKey'] === 'string') meta.bodyKey = m['bodyKey'];
  if (m['titleParams'] && typeof m['titleParams'] === 'object') {
    meta.titleParams = m['titleParams'] as Record<string, unknown>;
  }
  if (m['bodyParams'] && typeof m['bodyParams'] === 'object') {
    meta.bodyParams = m['bodyParams'] as Record<string, unknown>;
  }
  return Object.keys(meta).length > 0 ? meta : undefined;
}

/**
 * Every notification sentence, keyed by the **full dotted key** producers already
 * emit (`notifications.titles.taskCompleted`). Keyed by the whole path on purpose:
 * that string is the contract between producer and renderer, so the dictionary can
 * be read straight off `metadata.i18n.titleKey` with no second mapping.
 *
 * `{{param}}` placeholders match i18next's default syntax, so the web UI can use
 * these through `t()` unchanged.
 */
const VOCABULARY: Record<string, Record<string, string>> = {
  'notifications.titles.taskCreated': {
    en: 'Task created: {{title}}',
    zh: '任务已创建：{{title}}',
    es: 'Tarea creada: {{title}}',
    ja: 'タスクを作成しました: {{title}}',
    ko: '작업 생성됨: {{title}}',
    fr: 'Tâche créée : {{title}}',
    de: 'Aufgabe erstellt: {{title}}',
  },
  'notifications.titles.taskReadyForReview': {
    en: 'Task ready for review: {{title}}',
    zh: '任务待审核：{{title}}',
    es: 'Tarea lista para revisión: {{title}}',
    ja: 'タスクのレビュー準備完了: {{title}}',
    ko: '검토 준비 완료된 작업: {{title}}',
    fr: 'Tâche prête pour revue : {{title}}',
    de: 'Aufgabe bereit für das Review: {{title}}',
  },
  'notifications.titles.taskCompleted': {
    en: 'Task completed: {{title}}',
    zh: '任务已完成：{{title}}',
    es: 'Tarea completada: {{title}}',
    ja: 'タスクが完了しました: {{title}}',
    ko: '작업 완료됨: {{title}}',
    fr: 'Tâche terminée : {{title}}',
    de: 'Aufgabe abgeschlossen: {{title}}',
  },
  'notifications.titles.taskFailed': {
    en: 'Task failed: {{title}}',
    zh: '任务失败：{{title}}',
    es: 'Tarea fallida: {{title}}',
    ja: 'タスクが失敗しました: {{title}}',
    ko: '작업 실패: {{title}}',
    fr: 'Tâche échouée : {{title}}',
    de: 'Aufgabe fehlgeschlagen: {{title}}',
  },
  'notifications.titles.requirementApproved': {
    en: 'Requirement approved: {{title}}',
    zh: '需求已批准：{{title}}',
    es: 'Requisito aprobado: {{title}}',
    ja: '要件を承認しました: {{title}}',
    ko: '요구사항 승인됨: {{title}}',
    fr: 'Exigence approuvée : {{title}}',
    de: 'Anforderung genehmigt: {{title}}',
  },
  'notifications.titles.requirementRejected': {
    en: 'Requirement rejected: {{title}}',
    zh: '需求已拒绝：{{title}}',
    es: 'Requisito rechazado: {{title}}',
    ja: '要件を却下しました: {{title}}',
    ko: '요구사항 반려됨: {{title}}',
    fr: 'Exigence refusée : {{title}}',
    de: 'Anforderung abgelehnt: {{title}}',
  },
  'notifications.titles.requirementChangesRequested': {
    en: 'Requirement changes requested: {{title}}',
    zh: '需求已打回：{{title}}',
    es: 'Cambios solicitados en el requisito: {{title}}',
    ja: '要件に修正を依頼しました: {{title}}',
    ko: '요구사항 수정 요청됨: {{title}}',
    fr: 'Modifications demandées sur l\'exigence : {{title}}',
    de: 'Änderungen an der Anforderung angefordert: {{title}}',
  },
  'notifications.titles.mentionedYou': {
    en: '{{authorName}} mentioned you',
    zh: '{{authorName}} 提到了你',
    es: '{{authorName}} te mencionó',
    ja: '{{authorName}} があなたをメンションしました',
    ko: '{{authorName}} 님이 회원님을 언급했습니다',
    fr: '{{authorName}} vous a mentionné',
    de: '{{authorName}} hat dich erwähnt',
  },
  'notifications.titles.groupMessage': {
    en: '{{senderName}} in {{groupName}}',
    zh: '{{senderName}} 在 {{groupName}} 中',
    es: '{{senderName}} en {{groupName}}',
    ja: '{{groupName}} の {{senderName}}',
    ko: '{{groupName}}의 {{senderName}}',
    fr: '{{senderName}} dans {{groupName}}',
    de: '{{senderName}} in {{groupName}}',
  },
  'notifications.bodies.agentCreatedTask': {
    en: 'Agent created task "{{title}}"',
    zh: '智能体创建了任务「{{title}}」',
    es: 'El agente creó la tarea "{{title}}"',
    ja: 'エージェントがタスク "{{title}}" を作成しました',
    ko: '에이전트가 작업 "{{title}}"을(를) 생성했습니다',
    fr: 'L\'agent a créé la tâche "{{title}}"',
    de: 'Agent hat die Aufgabe "{{title}}" erstellt',
  },
  'notifications.bodies.taskStatusChanged': {
    en: 'Task "{{title}}" status changed to {{status}}',
    zh: '任务「{{title}}」状态已变为 {{status}}',
    es: 'La tarea "{{title}}" cambió de estado a {{status}}',
    ja: 'タスク "{{title}}" のステータスが {{status}} に変わりました',
    ko: '작업 "{{title}}"의 상태가 {{status}}(으)로 변경되었습니다',
    fr: 'Statut de la tâche "{{title}}" passé à {{status}}',
    de: 'Status der Aufgabe "{{title}}" geändert auf {{status}}',
  },
  'notifications.bodies.requirementApprovedBody': {
    en: 'Requirement "{{title}}" has been approved and is now in progress.',
    zh: '需求「{{title}}」已批准，正在进行中。',
    es: 'El requisito "{{title}}" fue aprobado y ahora está en curso.',
    ja: '要件 "{{title}}" が承認され、進行中になりました。',
    ko: '요구사항 "{{title}}"이(가) 승인되어 진행 중입니다.',
    fr: 'L\'exigence "{{title}}" a été approuvée et est en cours de traitement.',
    de: 'Anforderung "{{title}}" wurde genehmigt und ist jetzt in Bearbeitung.',
  },
  'notifications.bodies.requirementRejectedBody': {
    en: 'Requirement "{{title}}" has been rejected.{{reason}}',
    zh: '需求「{{title}}」已被拒绝。{{reason}}',
    es: 'El requisito "{{title}}" fue rechazado.{{reason}}',
    ja: '要件 "{{title}}" が却下されました。{{reason}}',
    ko: '요구사항 "{{title}}"이(가) 반려되었습니다.{{reason}}',
    fr: 'L\'exigence "{{title}}" a été refusée.{{reason}}',
    de: 'Anforderung "{{title}}" wurde abgelehnt.{{reason}}',
  },
  'notifications.bodies.requirementChangesRequestedBody': {
    en: 'Requirement "{{title}}" needs changes before approval — it is still pending.{{reason}}',
    zh: '需求「{{title}}」需修改后再审批 —— 仍处于待审批状态。{{reason}}',
    es: 'El requisito "{{title}}" necesita cambios antes de la aprobación; sigue pendiente.{{reason}}',
    ja: '要件 "{{title}}" は承認前に修正が必要です — 保留中のままです。{{reason}}',
    ko: '요구사항 "{{title}}"은(는) 승인 전에 수정이 필요합니다 — 아직 대기 상태입니다.{{reason}}',
    fr: 'L\'exigence "{{title}}" doit être modifiée avant approbation — elle est toujours en attente.{{reason}}',
    de: 'Anforderung "{{title}}" benötigt Änderungen vor der Genehmigung — sie ist weiterhin offen.{{reason}}',
  },
  'notifications.bodies.mentionPreview': {
    en: '{{itemTitle}}: {{preview}}',
    zh: '{{itemTitle}}：{{preview}}',
    es: '{{itemTitle}}: {{preview}}',
    ja: '{{itemTitle}}: {{preview}}',
    ko: '{{itemTitle}}: {{preview}}',
    fr: '{{itemTitle}} : {{preview}}',
    de: '{{itemTitle}}: {{preview}}',
  },

  // ── Approval requests ──────────────────────────────────────────────────────
  // The sentence a chat app shows on the approval card. These were authored as
  // English literals at the gates that open an approval, so the in-app card read
  // Chinese (the UI rebuilds the sentence from `details.subType`) while the very
  // same approval read English in Feishu.
  //
  // `{{tail}}` carries **content that must never be translated** — the review
  // gate appends the task description and its deliverables after the sentence.
  'notifications.approvalDesc.requirementProposed': {
    en: 'Agent "{{agentName}}" proposed requirement "{{title}}" (priority: {{priority}}).',
    zh: '智能体「{{agentName}}」提出了需求「{{title}}」（优先级：{{priority}}）。',
    es: 'El agente "{{agentName}}" propuso el requisito "{{title}}" (prioridad: {{priority}}).',
    ja: 'エージェント "{{agentName}}" が要件 "{{title}}" を提案しました（優先度: {{priority}}）。',
    ko: '에이전트 "{{agentName}}"이(가) 요구사항 "{{title}}"을(를) 제안했습니다 (우선순위: {{priority}}).',
    fr: 'L\'agent "{{agentName}}" a proposé l\'exigence "{{title}}" (priorité : {{priority}}).',
    de: 'Agent "{{agentName}}" hat die Anforderung "{{title}}" vorgeschlagen (Priorität: {{priority}}).',
  },
  'notifications.approvalDesc.requirementResubmitted': {
    en: 'Agent "{{agentName}}" resubmitted requirement "{{title}}" (priority: {{priority}}).',
    zh: '智能体「{{agentName}}」重新提交了需求「{{title}}」（优先级：{{priority}}）。',
    es: 'El agente "{{agentName}}" reenvió el requisito "{{title}}" (prioridad: {{priority}}).',
    ja: 'エージェント "{{agentName}}" が要件 "{{title}}" を再提出しました（優先度: {{priority}}）。',
    ko: '에이전트 "{{agentName}}"이(가) 요구사항 "{{title}}"을(를) 다시 제출했습니다 (우선순위: {{priority}}).',
    fr: 'L\'agent "{{agentName}}" a resoumis l\'exigence "{{title}}" (priorité : {{priority}}).',
    de: 'Agent "{{agentName}}" hat die Anforderung "{{title}}" erneut eingereicht (Priorität: {{priority}}).',
  },
  'notifications.approvalDesc.taskCreate': {
    en: 'Agent "{{agentName}}" wants to create task "{{title}}" (priority: {{priority}}).',
    zh: '智能体「{{agentName}}」想创建任务「{{title}}」（优先级：{{priority}}）。',
    es: 'El agente "{{agentName}}" quiere crear la tarea "{{title}}" (prioridad: {{priority}}).',
    ja: 'エージェント "{{agentName}}" がタスク "{{title}}" を作成しようとしています（優先度: {{priority}}）。',
    ko: '에이전트 "{{agentName}}"이(가) 작업 "{{title}}" 생성을 요청했습니다 (우선순위: {{priority}}).',
    fr: 'L\'agent "{{agentName}}" souhaite créer la tâche "{{title}}" (priorité : {{priority}}).',
    de: 'Agent "{{agentName}}" möchte die Aufgabe "{{title}}" erstellen (Priorität: {{priority}}).',
  },
  'notifications.approvalDesc.taskReview': {
    en: 'Task "{{title}}" has been submitted for your review.{{tail}}',
    zh: '任务「{{title}}」已提交审核。{{tail}}',
    es: 'La tarea "{{title}}" fue enviada para tu revisión.{{tail}}',
    ja: 'タスク "{{title}}" がレビューのため提出されました。{{tail}}',
    ko: '작업 "{{title}}"이(가) 검토를 위해 제출되었습니다.{{tail}}',
    fr: 'La tâche "{{title}}" a été soumise pour votre revue.{{tail}}',
    de: 'Aufgabe "{{title}}" wurde dir zum Review vorgelegt.{{tail}}',
  },

  // ── Approval form notes ─────────────────────────────────────────────────
  // Said when an approval request cannot be answered in one tap on a channel
  // that cannot collect typed input. Was an en/zh ternary inside the dispatcher;
  // now vocabulary-owned so every shipped language gets a sentence.
  'notifications.notes.approvalFreeform': {
    en: 'A choice that needs typed input cannot be completed here — answer inside the Markus app.',
    zh: '其中需要填写内容的选项无法在这里完成——请到 Markus 应用内回答。',
    es: 'Una opción que necesita texto no se puede completar aquí — responde dentro de la app Markus.',
    ja: '入力が必要な選択肢はここでは完了できません — Markus アプリ内で回答してください。',
    ko: '입력이 필요한 선택지는 여기서 완료할 수 없습니다 — Markus 앱에서 답변해 주세요.',
    fr: 'Un choix nécessitant une saisie ne peut pas être complété ici — répondez dans l\'app Markus.',
    de: 'Eine Option mit Texteingabe kann hier nicht ausgefüllt werden — antworte in der Markus-App.',
  },
  'notifications.notes.approvalForm': {
    en: '→ This request needs a full answer (several questions / typed input) — answer inside the Markus app.',
    zh: '→ 这个问题需要完整填写（多项/需要文字），请在 Markus 应用内回答。',
    es: '→ Esta solicitud necesita una respuesta completa (varias preguntas / texto) — responde dentro de la app Markus.',
    ja: '→ この質問は完全な入力が必要です（複数項目/文字入力）— Markus アプリ内で回答してください。',
    ko: '→ 이 질문은 전체 작성이 필요합니다(여러 항목/텍스트 입력) — Markus 앱에서 답변해 주세요.',
    fr: '→ Cette demande nécessite une réponse complète (plusieurs questions / saisie) — répondez dans l\'app Markus.',
    de: '→ Diese Anfrage braucht eine vollständige Antwort (mehrere Fragen / Texteingabe) — antworte in der Markus-App.',
  },

  // ── Stale-task detector ────────────────────────────────────────────────────
  // `notifications.titles.staleReview` was removed with the timed stale-review human
  // notification (Owner 2026-11-18). Historical notification rows that still carry the
  // key render their stored `title` instead (`notifyText.ts` passes it as
  // `defaultValue`), so nothing turns into a raw key on screen.
  'notifications.titles.stuckTask': {
    en: 'Stuck task',
    zh: '任务卡住',
    es: 'Tarea atascada',
    ja: '停滞しているタスク',
    ko: '막힌 작업',
    fr: 'Tâche bloquée',
    de: 'Festgefahrene Aufgabe',
  },
  'notifications.bodies.staleTaskInProgress': {
    en: 'Task "{{title}}" has been in_progress for {{hours}}h',
    zh: '任务「{{title}}」已进行 {{hours}} 小时',
    es: 'La tarea "{{title}}" lleva {{hours}} h en curso',
    ja: 'タスク "{{title}}" が in_progress のまま {{hours}} 時間経過しています',
    ko: '작업 "{{title}}"이(가) {{hours}}시간째 in_progress 상태입니다',
    fr: 'La tâche "{{title}}" est en cours depuis {{hours}} h',
    de: 'Aufgabe "{{title}}" ist seit {{hours}}h in_progress',
  },
  'notifications.bodies.staleTaskInReview': {
    en: 'Task "{{title}}" has been in review for {{hours}}h with no action',
    zh: '任务「{{title}}」已待审核 {{hours}} 小时且无动作',
    es: 'La tarea "{{title}}" lleva {{hours}} h en revisión sin acción',
    ja: 'タスク "{{title}}" が review のまま {{hours}} 時間操作がありません',
    ko: '작업 "{{title}}"이(가) {{hours}}시간째 검토 중이며 별도 조치가 없습니다',
    fr: 'La tâche "{{title}}" est en revue depuis {{hours}} h sans action',
    de: 'Aufgabe "{{title}}" ist seit {{hours}}h im Review, ohne dass etwas passiert',
  },

  // ── Escalation and the activity feed ───────────────────────────────────────
  'notifications.titles.agentNeedsHelp': {
    en: 'Agent needs help',
    zh: '智能体需要帮助',
    es: 'El agente necesita ayuda',
    ja: 'エージェントが助けを求めています',
    ko: '에이전트 도움 필요',
    fr: 'Un agent a besoin d\'aide',
    de: 'Agent braucht Hilfe',
  },
  'notifications.titles.taskComment': {
    en: 'Comment on task {{title}}',
    zh: '任务「{{title}}」有新评论',
    es: 'Comentario en la tarea {{title}}',
    ja: 'タスク {{title}} へのコメント',
    ko: '작업 {{title}}에 코멘트',
    fr: 'Commentaire sur la tâche {{title}}',
    de: 'Kommentar zu Aufgabe {{title}}',
  },

  // ── Enum parameters ────────────────────────────────────────────────────────
  // A value *inside* a sentence can be an enum the reader also needs translated
  // (`（优先级：normal）`). Kept in the same table so the renderer that owns the
  // language can resolve it; see `priorityLabel`.
  'common.priority.low': { en: 'Low', zh: '低', es: 'Baja', ja: '低', ko: '낮음', fr: 'Basse', de: 'Niedrig' },
  'common.priority.normal': { en: 'Normal', zh: '普通', es: 'Normal', ja: '通常', ko: '보통', fr: 'Normale', de: 'Normal' },
  'common.priority.high': { en: 'High', zh: '高', es: 'Alta', ja: '高', ko: '높음', fr: 'Haute', de: 'Hoch' },
  'common.priority.urgent': { en: 'Urgent', zh: '紧急', es: 'Urgente', ja: '緊急', ko: '긴급', fr: 'Urgent', de: 'Dringend' },

  // Status words, same reason: `状态已变为 completed` is still English inside a
  // Chinese sentence. Kept verbatim from the UI's `common.status` table.
  'common.status.pending': { en: 'Pending', zh: '待处理', es: 'Pendiente', ja: '承認待ち', ko: '대기 중', fr: 'En attente', de: 'Ausstehend' },
  'common.status.approved': { en: 'Approved', zh: '已批准', es: 'Aprobado', ja: '承認済み', ko: '승인됨', fr: 'Approuvé', de: 'Genehmigt' },
  'common.status.inProgress': { en: 'In Progress', zh: '进行中', es: 'En curso', ja: '進行中', ko: '진행 중', fr: 'En cours', de: 'In Bearbeitung' },
  'common.status.completed': { en: 'Completed', zh: '已完成', es: 'Completado', ja: '完了', ko: '완료됨', fr: 'Terminé', de: 'Abgeschlossen' },
  'common.status.failed': { en: 'Failed', zh: '失败', es: 'Fallido', ja: '失敗', ko: '실패', fr: 'Échec', de: 'Fehlgeschlagen' },
  'common.status.blocked': { en: 'Blocked', zh: '已阻塞', es: 'Bloqueado', ja: 'ブロック中', ko: '차단됨', fr: 'Bloqué', de: 'Blockiert' },
  'common.status.review': { en: 'Review', zh: '待审核', es: 'Revisión', ja: 'レビュー', ko: '검토', fr: 'Relecture', de: 'Prüfung' },
  'common.status.rejected': { en: 'Rejected', zh: '已拒绝', es: 'Rechazado', ja: '却下', ko: '반려됨', fr: 'Rejeté', de: 'Abgelehnt' },
  'common.status.cancelled': { en: 'Cancelled', zh: '已取消', es: 'Cancelado', ja: 'キャンセル済み', ko: '취소됨', fr: 'Annulé', de: 'Abgebrochen' },
  'common.status.active': { en: 'Active', zh: '活跃', es: 'Activo', ja: 'アクティブ', ko: '활성', fr: 'Actif', de: 'Aktiv' },
  'common.status.idle': { en: 'Idle', zh: '空闲', es: 'Inactivo', ja: 'アイドル', ko: '유휴', fr: 'Inactif', de: 'Leerlauf' },
  'common.status.working': { en: 'Working', zh: '工作中', es: 'Trabajo', ja: '作業中', ko: '작업 중', fr: 'En cours', de: 'Arbeitet' },
  'common.status.offline': { en: 'Offline', zh: '离线', es: 'Sin conexión', ja: 'オフライン', ko: '오프라인', fr: 'Hors ligne', de: 'Offline' },
  'common.status.paused': { en: 'Paused', zh: '已暂停', es: 'En pausa', ja: '一時停止中', ko: '일시중지됨', fr: 'En pause', de: 'Pausiert' },
  'common.status.error': { en: 'Error', zh: '错误', es: 'Error', ja: 'エラー', ko: '오류', fr: 'Erreur', de: 'Fehler' },
  'common.status.online': { en: 'Online', zh: '在线', es: 'En línea', ja: 'オンライン', ko: '온라인', fr: 'En ligne', de: 'Online' },
  'common.status.verified': { en: 'Verified', zh: '已验证', es: 'Verificado', ja: '検証済み', ko: '검증됨', fr: 'Vérifié', de: 'Verifiziert' },
  'common.status.outdated': { en: 'Outdated', zh: '已过期', es: 'Desactualizado', ja: '古い', ko: '구버전', fr: 'Obsolète', de: 'Veraltet' },
  'common.status.expired': { en: 'Expired', zh: '已过期', es: 'Expirado', ja: '期限切れ', ko: '만료됨', fr: 'Expiré', de: 'Abgelaufen' },
};

/** The task priority words, for a param embedded in a sentence. */
export function priorityLabel(value: string | undefined, locale?: string): string | undefined {
  return value ? notificationLabel(`common.priority.${value}`, locale) : undefined;
}

/**
 * The status word, for a param embedded in a sentence.
 *
 * Tries the value as written, then its camelCase form: task statuses are
 * `in_progress` while the string table is keyed `inProgress`, and a plain lookup
 * silently misses — leaving `状态已变为 in_progress` in a Chinese sentence.
 */
export function statusLabel(value: string | undefined, locale?: string): string | undefined {
  if (!value) return undefined;
  const camel = value.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
  return notificationLabel(`common.status.${value}`, locale)
    ?? (camel !== value ? notificationLabel(`common.status.${camel}`, locale) : undefined);
}

/**
 * Resolve the params that are themselves enum keys the reader needs translated
 * (`状态已变为 in_progress`, `（优先级：normal）`). The producer cannot do this — it
 * does not know the reader — and the renderer owns the language, so it happens
 * here. Content params (a task title, a preview, the review tail) pass through
 * untouched.
 *
 * One writer for every Node-side renderer: the outbound dispatcher and the
 * desktop OS-notification bridge both call this. The browser bundle cannot import
 * this package, so `web-ui/src/lib/notifyText.ts` keeps a guarded mirror.
 */
export function resolveNotificationEnumParams(
  params: Record<string, unknown> | undefined,
  locale?: string,
): Record<string, unknown> | undefined {
  if (!params) return undefined;
  const out: Record<string, unknown> = { ...params };
  if (typeof out['priority'] === 'string') {
    out['priority'] = priorityLabel(out['priority'] as string, locale) ?? out['priority'];
  }
  for (const key of ['status', 'statusKey'] as const) {
    if (typeof out[key] === 'string') {
      out[key] = statusLabel(out[key] as string, locale) ?? out[key];
    }
  }
  return out;
}

/** Every key this module can write. Exposed so a test can prove coverage. */
export function notificationVocabularyKeys(): string[] {
  return Object.keys(VOCABULARY);
}

/**
 * Fill `{{name}}` placeholders. A placeholder with no value is left **as-is** (it
 * is visible in the output on purpose) — silently deleting it is how a sentence
 * ends up reading "Task completed: " with the subject missing.
 */
function interpolate(template: string, params?: Record<string, unknown>): string {
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole,
  );
}

/**
 * The localized sentence for a vocabulary key, or `undefined` when the key is not
 * ours. Callers keep the raw text in that case: an unknown key means the producer
 * wrote something this module does not own, and inventing a string for it would be
 * worse than passing it through.
 */
export function notificationLabel(
  key: string | undefined,
  locale?: string,
  params?: Record<string, unknown>,
): string | undefined {
  if (!key) return undefined;
  const entry = VOCABULARY[key];
  if (!entry) return undefined;
  const template = entry[normalizeLanguage(locale)] ?? entry['en'];
  return template === undefined ? undefined : interpolate(template, params);
}

/**
 * The vocabulary as a nested resource for the web UI's i18next bootstrap, shaped
 * to drop into the `team` namespace (`{ titles, bodies }`). The UI therefore reads
 * the *same* module the outbound path does — one writer, no locale file to drift.
 */
export function notificationResources(locale?: string): Record<string, Record<string, string>> {
  const lang = normalizeLanguage(locale);
  const out: Record<string, Record<string, string>> = {};
  for (const [key, entry] of Object.entries(VOCABULARY)) {
    if (!key.startsWith('notifications.')) continue;
    const rest = key.slice('notifications.'.length);
    const dot = rest.indexOf('.');
    if (dot === -1) continue;
    const text = entry[lang] ?? entry['en'];
    if (text === undefined) continue;
    ((out[rest.slice(0, dot)] ??= {})[rest.slice(dot + 1)] = text);
  }
  return out;
}
