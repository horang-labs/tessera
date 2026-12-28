import * as dbProjects from '@/lib/db/projects';
import * as dbCollections from '@/lib/db/collections';
import * as dbSessions from '@/lib/db/sessions';
import * as dbTasks from '@/lib/db/tasks';
import { loadWorktreeBranches, type WorktreeBranches } from '@/lib/db/worktrees';
import type { ProjectViewMembership } from './project-view-membership';

export type ProjectViewSession = dbSessions.SessionRow & {
  /** Stable representative Project for global surfaces, independent of this view. */
  originProjectId: string;
};

function getProjectCollectionIds(projectId: string): Set<string> {
  return new Set(dbCollections.getCollections(projectId).map((collection) => collection.id));
}

function projectSessions<T extends { sessions: dbSessions.SessionRow[] }>(
  result: T,
  projectCollectionIds: Set<string>,
): Omit<T, 'sessions'> & { sessions: ProjectViewSession[] } {
  return {
    ...result,
    sessions: result.sessions.map((session) => ({
      ...session,
      originProjectId: session.project_id,
      collection_id:
        session.collection_id && projectCollectionIds.has(session.collection_id)
          ? session.collection_id
          : null,
    })),
  };
}

function projectWorktrees(
  projectViewId: string,
  membership: ProjectViewMembership,
  activeSessionIds: Set<string>,
  projectCollectionIds: Set<string>,
  options: { includeArchived?: boolean; creationBranch?: string; branches?: WorktreeBranches } = {},
) {
  const worktrees = dbTasks.getTasksForProjectView(membership, activeSessionIds, options);

  return worktrees.map((worktree) => ({
    ...worktree,
    projectViewId,
    collectionId:
      worktree.collectionId && projectCollectionIds.has(worktree.collectionId)
        ? worktree.collectionId
        : undefined,
  }));
}

function getViewMembership(
  projectId: string,
  projectWorktree = dbProjects.getProjectWorktree(projectId),
): ProjectViewMembership {
  const project = dbProjects.getProject(projectId);
  const hasProjectRootPathMismatch = Boolean(
    project
    && projectWorktree?.filesystemPath
    && project.decoded_path !== projectWorktree.filesystemPath,
  );
  return projectWorktree
    ? {
        kind: 'canonical-worktree',
        worktreeId: projectWorktree.id,
        currentBranch: projectWorktree.currentBranch,
        ...(project && hasProjectRootPathMismatch
          ? {
              projectRootFallback: {
                projectId: project.id,
                workDir: project.decoded_path,
              },
            }
          : {}),
      }
    : { kind: 'non-git-project', projectId };
}

/**
 * Branches are historical creation metadata, not live Git refs. This keeps a
 * deleted branch selectable as long as it still has Project View records.
 */
export function getProjectViewCreationBranches(
  projectId: string,
  branches?: WorktreeBranches,
): string[] {
  const membership = getViewMembership(
    projectId,
    dbProjects.getProjectWorktree(projectId, branches),
  );
  return [...new Set([
    ...dbSessions.getProjectViewSessionCreationBranches(membership),
    ...dbTasks.getProjectViewWorktreeCreationBranches(membership),
  ])].sort((left, right) => left.localeCompare(right, undefined, { sensitivity: 'base' }));
}

/**
 * The read boundary for a selected Project. Direct Sessions are projected from
 * its canonical Worktree; creation branch is optional view-only filtering.
 */
export function getProjectViewProjection(
  projectId: string,
  options: {
    limitPerStatus?: number;
    activeSessionIds?: Set<string>;
    creationBranch?: string;
    /** Preloaded branches; when given, no checkout is read. */
    branches?: WorktreeBranches;
  } = {},
) {
  const projectWorktree = dbProjects.getProjectWorktree(projectId, options.branches);
  const membership = getViewMembership(projectId, projectWorktree);
  const projectCollectionIds = getProjectCollectionIds(projectId);
  const result = projectSessions(dbSessions.getSessionsForProjectViewGrouped(membership, {
    limitPerStatus: options.limitPerStatus,
    creationBranch: options.creationBranch,
  }), projectCollectionIds);
  const linkedWorktrees = projectWorktrees(
    projectId,
    membership,
    options.activeSessionIds ?? new Set(),
    projectCollectionIds,
    { creationBranch: options.creationBranch, branches: options.branches },
  );
  return { projectWorktree, linkedWorktrees, ...result };
}

/** Read the branches `getProjectViewWorktrees` needs without blocking the event loop. */
export async function loadProjectViewBranches(projectId: string): Promise<WorktreeBranches> {
  const projectWorktreeId = dbProjects.getProject(projectId)?.project_worktree_id;
  if (!projectWorktreeId) return new Map();
  return loadWorktreeBranches([
    projectWorktreeId,
    ...dbTasks.getActiveWorktreeIdsInScope(projectWorktreeId),
  ]);
}

export function getProjectViewWorktrees(
  projectId: string,
  activeSessionIds: Set<string> = new Set(),
  options: { includeArchived?: boolean; creationBranch?: string; branches?: WorktreeBranches } = {},
) {
  return projectWorktrees(
    projectId,
    getViewMembership(projectId, dbProjects.getProjectWorktree(projectId, options.branches)),
    activeSessionIds,
    getProjectCollectionIds(projectId),
    options,
  );
}

/** Project Views that show a canonical Task or open its Worktree directly, including archives. */
export function getTaskProjectViewIds(taskId: string): string[] {
  return getTaskProjectViewIdsByTask([taskId]).get(taskId) ?? [];
}

/** Resolve several archived Task appearances without reading any checkout. */
export function getTaskProjectViewIdsByTask(
  taskIds: readonly string[],
): Map<string, string[]> {
  return dbTasks.getVisibleProjectIdsByTask(taskIds);
}

export function getProjectViewSessions(
  projectId: string,
  options: { limit?: number; cursor?: string; creationBranch?: string } = {},
) {
  return projectSessions(dbSessions.getSessionsForProjectView(getViewMembership(projectId), {
    ...options,
  }), getProjectCollectionIds(projectId));
}

export function getProjectViewSessionsByStatus(
  projectId: string,
  statusGroup: string,
  options: { limit?: number; cursor?: string; creationBranch?: string } = {},
) {
  return projectSessions(
    dbSessions.getSessionsForProjectViewByStatus(
      getViewMembership(projectId),
      statusGroup,
      options,
    ),
    getProjectCollectionIds(projectId),
  );
}

/** @-mention Session references, classified exactly as the current Project View renders them. */
export function getProjectViewReferenceSessions(projectId: string, currentSessionId: string) {
  const projection = getProjectViewProjection(projectId, { limitPerStatus: 100_000 });
  const mapSession = (session: { id: string; title: string }) => ({
    sessionId: session.id,
    title: session.title || '(generating title)',
  });
  return {
    chats: projection.sessions
      .filter((session) => session.id !== currentSessionId)
      .map(mapSession),
    tasks: projection.linkedWorktrees
      .flatMap((worktree) => worktree.sessions)
      .filter((session) => session.id !== currentSessionId)
      .map(mapSession),
  };
}
