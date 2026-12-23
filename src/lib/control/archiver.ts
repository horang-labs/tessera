import { restoreArchivedChat, setTaskArchived } from '@/lib/archive/archive-service';
import { getDb } from '@/lib/db/database';
import * as dbSessions from '@/lib/db/sessions';
import logger from '@/lib/logger';
import { getTaskProjectViewIds } from '@/lib/projects/project-view-projection';
import {
  isSessionOperationConflictError,
  isTerminalHandoffConflictError,
} from '@/lib/terminal/terminal-handoff-lock';
import { broadcastSessionMutation, broadcastTaskMutation } from '@/lib/ws/mutation-broadcast';
import { ControlOperationError, type ControlArchiver } from './service';
import { createRequiredControlUserIdResolver } from './required-user-context';

/** Archive and restore through the app's own archive service, then refresh every window. */
export function createDatabaseControlArchiver(options: {
  userId?: string;
  resolveUserId?: () => Promise<string | undefined>;
}): ControlArchiver {
  const requireUserId = createRequiredControlUserIdResolver(options);
  return {
    async setWorktreeArchived(worktreeId, archived) {
      const userId = await requireUserId();
      const task = getDb()
        .prepare('SELECT id, project_id, archived FROM tasks WHERE public_worktree_id = ?')
        .get(worktreeId) as { id: string; project_id: string; archived: number } | undefined;
      if (!task) {
        throw new ControlOperationError(
          'WORKTREE_NOT_FOUND', 'The requested Worktree does not exist.', 404, { worktreeId },
        );
      }
      // Repeating must not push back the archive date that retention counts from.
      if (Boolean(task.archived) === archived) return;
      const affectedProjectIds = getTaskProjectViewIds(task.id);
      try {
        await setTaskArchived(task.id, archived, userId);
      } catch (error) {
        throw toArchiveError(error, 'WORKTREE_ARCHIVE_CONFLICT', { worktreeId });
      }
      const mutation = {
        kind: 'updated' as const,
        projectId: task.project_id,
        taskId: task.id,
        archived,
        affectedProjectIds,
      };
      broadcastTaskMutation(userId, mutation);
      broadcastSessionMutation(userId, mutation);
    },

    async unarchiveSession(sessionId) {
      const userId = await requireUserId();
      const session = dbSessions.getSession(sessionId);
      if (!session || session.deleted) {
        throw new ControlOperationError(
          'SESSION_NOT_FOUND', 'The requested Session does not exist.', 404, { sessionId },
        );
      }
      try {
        await restoreArchivedChat(sessionId, userId);
      } catch (error) {
        throw toArchiveError(error, 'SESSION_ARCHIVE_CONFLICT', { sessionId });
      }
      broadcastSessionMutation(userId, {
        kind: 'updated',
        projectId: session.project_id,
        sessionId,
        taskId: session.task_id ?? undefined,
        archived: false,
        affectedProjectIds: session.task_id
          ? getTaskProjectViewIds(session.task_id)
          : [session.project_id],
      });
    },
  };
}

function toArchiveError(
  error: unknown,
  conflictCode: 'WORKTREE_ARCHIVE_CONFLICT' | 'SESSION_ARCHIVE_CONFLICT',
  details: Record<string, string>,
): ControlOperationError {
  if (isSessionOperationConflictError(error) || isTerminalHandoffConflictError(error)) {
    return new ControlOperationError(conflictCode, error.message, 409, { ...details, reason: error.code });
  }
  const message = error instanceof Error ? error.message : '';
  if (message === 'Cannot restore because the worktree is unavailable') {
    return new ControlOperationError(
      'WORKTREE_UNAVAILABLE', 'The Worktree folder no longer exists, so it cannot be restored.', 409, details,
    );
  }
  if (message === 'Sessions of an archived task must be restored through their task') {
    return new ControlOperationError(
      conflictCode, 'Restore the archived parent Worktree instead.', 409,
      { ...details, reason: 'worktree_archived' },
    );
  }
  logger.error({ ...details, error }, 'Control archive update failed');
  return new ControlOperationError(
    'INSTANCE_UNAVAILABLE', 'The archive state could not be changed.', 500, details,
  );
}
