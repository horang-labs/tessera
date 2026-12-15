import { getDb } from '../db/database';
import { getSession, updateSession } from '../db/sessions';
import { summaryRow, type SessionSummary } from '../session/session-summary';
import { syncSingleSessionTaskTitleFromSession } from '../task-title-sync';
import { broadcastSessionMutation } from '../ws/mutation-broadcast';
import { ControlOperationError, type SessionProgressPatch } from './service';

/** The CLI and the hover card share the same persisted snapshot. */
export function accessSessionProgress(sessionId: string, userId: string, patch?: SessionProgressPatch) {
  function load() {
    const row = getSession(sessionId);
    if (!row || row.deleted) throw new ControlOperationError('SESSION_NOT_FOUND', 'Session not found.', 404);
    const saved = summaryRow(sessionId)?.card;
    const card: SessionSummary | null = saved ? JSON.parse(saved) : null;
    return { row, card };
  }

  if (!patch) {
    const { row, card } = load();
    return { sessionId, title: row.title, titlePinned: !!row.has_custom_title, card };
  }

  const result = getDb().immediateTransaction(() => {
    const { row, card } = load();
    const title = row.has_custom_title ? row.title : patch.title ?? row.title;
    const next: SessionSummary = {
      purpose: '', progress: '', stage: '', remaining: '', sampled: false,
      ...card, ...patch, title, updatedAt: new Date().toISOString(),
    };
    getDb().prepare(`INSERT INTO session_summaries(session_id,user_id,card) VALUES (?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET card=excluded.card`).run(sessionId, userId, JSON.stringify(next));
    if (title !== row.title) {
      updateSession(sessionId, { title }, { skipTimestamp: true });
      syncSingleSessionTaskTitleFromSession(sessionId, title);
    }
    return { sessionId, title, titlePinned: !!row.has_custom_title, card: next, row };
  });
  const { row, ...data } = result;
  if (data.title !== row.title) {
    broadcastSessionMutation(userId, {
      kind: 'updated',
      sessionId,
      projectId: row.project_id,
      taskId: row.task_id ?? undefined,
      titleChange: {
        previousTitle: row.title,
        previousPinned: !!row.has_custom_title,
        title: data.title,
        source: 'agent',
      },
    });
  }
  return data;
}

/** Keep the saved hover card's title equal to the Session title after the title is restored. */
export function syncSessionCardTitle(sessionId: string, title: string): void {
  const saved = summaryRow(sessionId)?.card;
  if (!saved) return;
  const card: SessionSummary = { ...JSON.parse(saved), title };
  getDb().prepare('UPDATE session_summaries SET card=? WHERE session_id=?').run(JSON.stringify(card), sessionId);
}
