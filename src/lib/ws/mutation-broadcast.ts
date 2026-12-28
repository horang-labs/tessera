import { wsServer } from './server';
import type { PreparationStatus } from '@/lib/projects/preparation-status-policy';
import type { WorkflowStatus } from '@/types/task-entity';
import type { SessionTitleChange } from './message-types';

export function getOriginClientIdFromRequest(req: Request | { headers: Headers }): string | undefined {
  const value = req.headers.get('x-tessera-client-id');
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function broadcastSessionMutation(userId: string, params: {
  kind: 'created' | 'updated' | 'deleted' | 'reordered' | 'project_reordered' | 'project_deleted';
  originClientId?: string;
  projectId?: string;
  sessionId?: string;
  taskId?: string;
  archived?: boolean;
  affectedProjectIds?: string[];
  titleChange?: SessionTitleChange;
}): void {
  wsServer.sendToUser(userId, { type: 'session_mutated', ...params });
}

export function broadcastSessionTitleGeneration(
  userId: string,
  sessionId: string,
  isGenerating: boolean,
): void {
  wsServer.sendToUser(userId, {
    type: 'session_title_generation',
    sessionId,
    isGenerating,
  });
}

export function broadcastTaskMutation(userId: string, params: {
  kind: 'created' | 'updated' | 'deleted' | 'reordered';
  originClientId?: string;
  projectId: string;
  taskId?: string;
  sessionId?: string;
  title?: string;
  workflowStatus?: WorkflowStatus;
  preparationStatus?: PreparationStatus;
  archived?: boolean;
  affectedProjectIds?: string[];
}): void {
  wsServer.sendToUser(userId, { type: 'task_mutated', ...params });
}

export function broadcastCollectionMutation(userId: string, params: {
  kind: 'created' | 'updated' | 'deleted';
  originClientId?: string;
  projectId: string;
}): void {
  wsServer.sendToUser(userId, { type: 'collection_mutated', ...params });
}
