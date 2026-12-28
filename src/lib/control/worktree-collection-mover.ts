import { getDb } from '@/lib/db/database';
import { updateTask } from '@/lib/db/tasks';
import logger from '@/lib/logger';
import { broadcastTaskMutation } from '@/lib/ws/mutation-broadcast';
import { ControlOperationError, type ControlWorktreeCollectionMover } from './service';
import { createRequiredControlUserIdResolver } from './required-user-context';

/**
 * Move a Worktree into or out of a Collection the way the app's own task update does:
 * the task and all of its Sessions change together, then every window refreshes.
 */
export function createDatabaseControlWorktreeCollectionMover(options: {
  userId?: string;
  resolveUserId?: () => Promise<string | undefined>;
}): ControlWorktreeCollectionMover {
  const requireUserId = createRequiredControlUserIdResolver(options);
  return {
    async move(worktreeId, collectionId) {
      const userId = await requireUserId();
      const task = getDb()
        .prepare('SELECT id, project_id FROM tasks WHERE public_worktree_id = ?')
        .get(worktreeId) as { id: string; project_id: string } | undefined;
      if (!task) {
        throw new ControlOperationError(
          'WORKTREE_NOT_FOUND',
          'The requested Worktree does not exist.',
          404,
          { worktreeId },
        );
      }
      try {
        updateTask(task.id, { collection_id: collectionId });
      } catch (error) {
        logger.error({ worktreeId, error }, 'Control Worktree collection move failed');
        throw new ControlOperationError(
          'INSTANCE_UNAVAILABLE',
          'The Worktree could not be moved.',
          500,
          { worktreeId },
        );
      }
      broadcastTaskMutation(userId, {
        kind: 'updated',
        projectId: task.project_id,
        taskId: task.id,
      });
    },
  };
}
