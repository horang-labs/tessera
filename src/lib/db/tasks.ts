/**
 * Task CRUD and query operations backed by SQLite.
 */

import { getDb } from './database';
import logger from '../logger';
import type { WorkflowStatus, TaskEntity, TaskSession } from '@/types/task-entity';
import {
  effectiveTaskPrRelation,
  type TaskPrRelation,
  type TaskPrState,
  type TaskPrStatus,
} from '@/types/task-pr-status';
import {
  createPendingWorktree,
  getWorktree,
  resolveCanonicalWorktree,
  type WorktreeBranches,
} from './worktrees';
import { readPreparationStatus } from '@/lib/projects/preparation-status-policy';
import { extractSessionKind } from './sessions';
import {
  PARENT_FIRST_WORKTREE_PATH_SQL,
  resolveEffectiveWorktreeCheckout,
} from './worktree-identity';
import type { ProjectViewMembership } from '@/lib/projects/project-view-membership';
import { areCrossEnvironmentFilesystemPathsEquivalent } from '@/lib/filesystem/path-equivalence';

export interface TaskRow {
  id: string;
  public_worktree_id: string;
  project_id: string;
  title: string;
  collection_id: string | null;
  workflow_status: string;
  worktree_branch: string | null;
  worktree_path: string | null;
  creation_scope_worktree_id: string | null;
  creation_scope_branch: string | null;
  start_point: string | null;
  archived: number;
  archived_at: string | null;
  worktree_deleted_at: string | null;
  summary: string | null;
  sort_order: number;
  pr_number: number | null;
  pr_url: string | null;
  pr_state: string | null;
  pr_merged_at: string | null;
  pr_last_synced: string | null;
  pr_unsupported: number;
  remote_branch_exists: number | null;
  pr_head_ref_oid: string | null;
  pr_relation: string | null;
  pr_status_known: number;
  preparation_status: string | null;
  preparation_started_at: string | null;
  preparation_finished_at: string | null;
  preparation_exit_code: number | null;
  preparation_output: string | null;
  created_at: string;
  updated_at: string;
}

type TaskPrRow = Pick<
  TaskRow,
  | 'pr_number'
  | 'pr_url'
  | 'pr_state'
  | 'pr_merged_at'
  | 'pr_last_synced'
  | 'pr_head_ref_oid'
  | 'pr_relation'
>;

function readPrStatusFromRow(row: TaskPrRow): TaskPrStatus | undefined {
  if (row.pr_number === null || row.pr_url === null || row.pr_state === null || row.pr_last_synced === null) {
    return undefined;
  }
  const state = row.pr_state as TaskPrState;
  return {
    number: row.pr_number,
    url: row.pr_url,
    state,
    relation: effectiveTaskPrRelation({
      state,
      relation: row.pr_relation === 'current' || row.pr_relation === 'historical'
        ? (row.pr_relation as TaskPrRelation)
        : undefined,
    }),
    mergedAt: row.pr_merged_at ?? undefined,
    lastSynced: row.pr_last_synced,
    headRefOid: row.pr_head_ref_oid ?? undefined,
  };
}

interface SessionForTask {
  id: string;
  project_id: string;
  title: string;
  provider: string;
  provider_state: string | null;
  updated_at: string;
}

export interface WorktreeCreationScope {
  originWorktreeId: string;
  branch: string | null;
}

export function hasActiveWorktreeCreationScope(
  originWorktreeId: string,
  branch: string,
): boolean {
  const row = getDb().prepare(`
    SELECT 1
    FROM tasks
    WHERE creation_scope_worktree_id = ?
      AND creation_scope_branch = ?
      AND archived = 0
    LIMIT 1
  `).get(originWorktreeId, branch);
  return Boolean(row);
}

/** Immutable branch labels recorded when managed Worktrees were created. */
export function getProjectViewWorktreeCreationBranches(
  membership: ProjectViewMembership,
): string[] {
  if (membership.kind === 'non-git-project') return [];
  return (getDb().prepare(`
    SELECT DISTINCT creation_scope_branch AS branch
    FROM tasks INDEXED BY idx_tasks_creation_scope
    WHERE creation_scope_worktree_id = ?
      AND creation_scope_branch IS NOT NULL
    ORDER BY creation_scope_branch COLLATE NOCASE ASC
  `).all(membership.worktreeId) as Array<{ branch: string }>).map(({ branch }) => branch);
}

export interface ArchivedTaskQueryOptions {
  query?: string;
  limit?: number;
  offset?: number;
}

function escapeLikePattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
}

function archivedTaskWhere(
  projectId?: string,
  query?: string,
): { sql: string; params: unknown[] } {
  const conditions = ['t.archived = 1'];
  const params: unknown[] = [];

  if (projectId) {
    conditions.push('t.project_id = ?');
    params.push(projectId);
  }

  const normalizedQuery = query?.trim();
  if (normalizedQuery) {
    const pattern = escapeLikePattern(normalizedQuery);
    conditions.push(`(
      t.title LIKE ? ESCAPE '\\'
      OR t.project_id LIKE ? ESCAPE '\\'
      OR COALESCE(t.worktree_branch, '') LIKE ? ESCAPE '\\'
      OR COALESCE(p.display_name, '') LIKE ? ESCAPE '\\'
      OR COALESCE(p.decoded_path, '') LIKE ? ESCAPE '\\'
      OR EXISTS (
        SELECT 1
        FROM sessions s
        WHERE s.task_id = t.id
          AND s.deleted = 0
          AND (
            s.title LIKE ? ESCAPE '\\'
            OR COALESCE(s.work_dir, '') LIKE ? ESCAPE '\\'
          )
      )
    )`);
    params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern);
  }

  return { sql: conditions.join(' AND '), params };
}

/**
 * Map a TaskRow + child sessions to a TaskEntity.
 */
function mapRowToEntity(
  row: TaskRow,
  sessionData: { sessions: TaskSession[]; workDir?: string; worktreeManaged?: boolean }
): TaskEntity {
  const parentWorkDir = resolveEffectiveWorktreeCheckout(row).path;
  return {
    id: row.id,
    worktreeId: row.public_worktree_id,
    projectId: row.project_id,
    projectViewId: row.project_id,
    title: row.title,
    collectionId: row.collection_id ?? undefined,
    workflowStatus: row.workflow_status as WorkflowStatus,
    worktreeBranch: row.worktree_branch ?? undefined,
    workDir: parentWorkDir ?? sessionData.workDir,
    ...(row.creation_scope_worktree_id
      ? {
          creationScope: {
            originWorktreeId: row.creation_scope_worktree_id,
            branch: row.creation_scope_branch,
          },
        }
      : {}),
    ...(row.start_point ? { startPoint: row.start_point } : {}),
    worktreeManaged: parentWorkDir ? true : sessionData.worktreeManaged,
    archived: !!row.archived,
    archivedAt: row.archived_at ?? undefined,
    worktreeDeletedAt: row.worktree_deleted_at ?? undefined,
    summary: row.summary ?? undefined,
    sortOrder: row.sort_order ?? 0,
    prStatus: readPrStatusFromRow(row),
    prStatusKnown: !!row.pr_status_known,
    prUnsupported: !!row.pr_unsupported,
    preparationStatus: readPreparationStatus(row.preparation_status),
    remoteBranchExists:
      row.remote_branch_exists === null || row.remote_branch_exists === undefined
        ? undefined
        : !!row.remote_branch_exists,
    sessions: sessionData.sessions,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Load child sessions for a given task ID.
 *
 * Individually archived sessions are left out by default: they no longer belong
 * to the task's active surfaces (sidebar, board) and are listed as their own
 * archive entries instead. Callers that need the full set — the archive view of
 * an archived task, permanent deletion — pass `includeArchived`.
 */
function loadTaskSessions(
  taskId: string,
  activeSessionIds: Set<string>,
  options: {
    includeArchived?: boolean;
    projectViewMembership?: ProjectViewMembership;
  } = {}
): { sessions: TaskSession[]; workDir?: string; worktreeManaged?: boolean } {
  const db = getDb();
  const canonicalMembership = options.projectViewMembership?.kind === 'canonical-worktree'
    ? options.projectViewMembership
    : undefined;
  const ownership = canonicalMembership
    ? { sql: 'worktree_id = ?', params: [canonicalMembership.worktreeId] }
    : { sql: 'task_id = ?', params: [taskId] };
  const branchScope = canonicalMembership
    ? {
        sql: `AND (
          scope_branch IS NULL
          OR (? IS NOT NULL AND scope_branch = ?)
        )`,
        params: [
          canonicalMembership.currentBranch,
          canonicalMembership.currentBranch,
        ],
      }
    : { sql: '', params: [] };
  const rows = db.prepare(`
    SELECT id, project_id, title, provider, provider_state, created_at, updated_at, work_dir, worktree_managed, archived, favorited_at, sort_order
    FROM sessions
    WHERE ${ownership.sql}
      AND deleted = 0
      ${branchScope.sql}
    ORDER BY sort_order ASC, created_at DESC
  `).all(...ownership.params, ...branchScope.params) as (SessionForTask & {
    work_dir?: string | null;
    worktree_managed?: number | null;
    archived?: number | null;
    favorited_at?: string | null;
    created_at: string;
    sort_order: number;
  })[];

  const sessions = rows
    .filter((r) => options.includeArchived || !r.archived)
    .map((r) => ({
      id: r.id,
      originProjectId: r.project_id,
      title: r.title,
      provider: r.provider,
      lastModified: r.updated_at,
      isRunning: activeSessionIds.has(r.id),
      archived: Boolean(r.archived),
      kind: extractSessionKind(r.provider_state),
      favoritedAt: r.favorited_at ?? undefined,
      sortOrder: r.sort_order,
    }));

  // Derive workDir from the first session that has one. Archived children still
  // count: the worktree belongs to the task, not to any single session, and it
  // must stay resolvable even when the session that recorded it is archived.
  const worktreeRow = rows
    .filter((row) => Boolean(row.work_dir?.trim()))
    .sort((left, right) => left.created_at.localeCompare(right.created_at) || left.id.localeCompare(right.id))[0];
  const workDir = worktreeRow?.work_dir ?? undefined;
  const worktreeManaged = workDir
    ? rows.some((r) => r.work_dir === workDir && r.worktree_managed === 1)
    : undefined;

  return { sessions, workDir, worktreeManaged };
}

/**
 * Get all tasks for a project with their child sessions.
 */
export function getTasksForProjectView(
  membership: ProjectViewMembership,
  activeSessionIds: Set<string> = new Set(),
  options: { includeArchived?: boolean; creationBranch?: string; branches?: WorktreeBranches } = {}
): TaskEntity[] {
  const db = getDb();
  const where = membership.kind === 'canonical-worktree'
    ? {
        sql: `creation_scope_worktree_id = ? ${options.creationBranch === undefined
          ? ''
          : 'AND creation_scope_branch = ?'}`,
        params: [
          membership.worktreeId,
          ...(options.creationBranch === undefined ? [] : [options.creationBranch]),
        ],
      }
    : { sql: 'project_id = ?', params: [membership.projectId] };
  const rows = db.prepare(`
    SELECT * FROM tasks
    WHERE ${where.sql} ${options.includeArchived ? '' : 'AND archived = 0'}
    ORDER BY sort_order ASC, created_at DESC
  `).all(...where.params) as TaskRow[];

  return rows.map((row) => {
    return mapRowToEntity(
      row,
      loadTaskSessions(
        row.id,
        activeSessionIds,
        membership.kind === 'canonical-worktree'
          ? {
              projectViewMembership: {
                kind: 'canonical-worktree',
                worktreeId: row.public_worktree_id,
                currentBranch: getWorktree(row.public_worktree_id, options.branches)?.currentBranch
                  ?? row.worktree_branch,
              },
            }
          : {},
      ),
    );
  });
}

/** Worktrees of the unarchived Tasks created in a Project folder. */
export function getActiveWorktreeIdsInScope(creationScopeWorktreeId: string): string[] {
  return (getDb().prepare(`
    SELECT public_worktree_id AS id FROM tasks
    WHERE creation_scope_worktree_id = ? AND archived = 0
  `).all(creationScopeWorktreeId) as Array<{ id: string }>).map(({ id }) => id);
}

/**
 * Project Views that show each Task: those whose folder is its creation scope
 * (or its owner, for a non-git Project) and those rooted at its own Worktree.
 * Membership never depends on the checked-out branch, so this stays in SQLite.
 */
export function getVisibleProjectIdsByTask(taskIds: readonly string[]): Map<string, string[]> {
  const select = getDb().prepare(`
    SELECT p.id
    FROM tasks t
    JOIN projects p ON p.visible = 1
    LEFT JOIN worktrees w ON w.id = p.project_worktree_id
    WHERE t.id = ?
      AND CASE WHEN w.id IS NULL
        THEN t.project_id = p.id
        ELSE w.id IN (t.public_worktree_id, t.creation_scope_worktree_id)
      END
    ORDER BY p.sort_order, p.display_name
  `);
  const result = new Map<string, string[]>();
  for (const taskId of new Set(taskIds)) {
    const ids = (select.all(taskId) as Array<{ id: string }>).map(({ id }) => id);
    if (ids.length > 0) result.set(taskId, ids);
  }
  return result;
}

/**
 * Get a single task by ID with its child sessions.
 */
export function getTask(
  id: string,
  activeSessionIds: Set<string> = new Set(),
  options: { includeArchivedSessions?: boolean } = {}
): TaskEntity | undefined {
  const db = getDb();
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
  if (!row) return undefined;
  return mapRowToEntity(
    row,
    loadTaskSessions(
      id,
      activeSessionIds,
      { includeArchived: options.includeArchivedSessions },
    )
  );
}

export function getArchivedTasks(
  activeSessionIds: Set<string> = new Set(),
  projectId?: string,
  options: ArchivedTaskQueryOptions = {},
): TaskEntity[] {
  const db = getDb();
  const where = archivedTaskWhere(projectId, options.query);
  const limitSql = options.limit !== undefined ? 'LIMIT ? OFFSET ?' : '';
  const params = [...where.params];
  if (options.limit !== undefined) {
    params.push(options.limit, options.offset ?? 0);
  }

  const rows = db.prepare(`
    SELECT t.*
    FROM tasks t
    LEFT JOIN projects p ON p.id = t.project_id
    WHERE ${where.sql}
    ORDER BY COALESCE(t.archived_at, t.updated_at) DESC
    ${limitSql}
  `).all(...params) as TaskRow[];

  // An archived task owns every child session, including ones that were
  // archived individually before the task itself was — they are no longer
  // listed as standalone chat entries, so the task entry has to show them.
  return rows.map((row) =>
    mapRowToEntity(
      row,
      loadTaskSessions(
        row.id,
        activeSessionIds,
        { includeArchived: true },
      ),
    )
  );
}

export function countArchivedTasks(projectId?: string, query?: string): number {
  const where = archivedTaskWhere(projectId, query);
  const row = getDb().prepare(`
    SELECT COUNT(*) as cnt
    FROM tasks t
    LEFT JOIN projects p ON p.id = t.project_id
    WHERE ${where.sql}
  `).get(...where.params) as { cnt: number } | undefined;
  return row?.cnt ?? 0;
}

/**
 * Create a new task record.
 */
export function createTask(params: {
  id: string;
  projectId: string;
  title: string;
  collectionId?: string;
  workflowStatus?: WorkflowStatus;
  worktreeBranch?: string;
  worktreePath?: string;
  creationScope?: WorktreeCreationScope;
  startPoint?: string;
}): string {
  const db = getDb();
  const now = new Date().toISOString();
  const publicWorktreeId = params.worktreePath
    ? resolveCanonicalWorktree(params.worktreePath)?.id ?? createPendingWorktree()
    : createPendingWorktree();
  db.prepare(`
    INSERT INTO tasks (
      id, public_worktree_id, project_id, title, collection_id, workflow_status,
      worktree_branch, worktree_path, creation_scope_worktree_id,
      creation_scope_branch, start_point, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    params.id,
    publicWorktreeId,
    params.projectId,
    params.title,
    params.collectionId ?? null,
    params.workflowStatus ?? 'todo',
    params.worktreeBranch ?? null,
    params.worktreePath ?? null,
    params.creationScope?.originWorktreeId ?? null,
    params.creationScope?.branch ?? null,
    params.startPoint ?? null,
    now,
    now,
  );
  logger.info({ taskId: params.id, projectId: params.projectId }, 'Task created');
  return publicWorktreeId;
}

export function setTaskWorktreeCheckout(
  id: string,
  checkout: {
    branch: string;
    path: string;
    creationScope?: WorktreeCreationScope;
    startPoint?: string;
  },
): void {
  const now = new Date().toISOString();
  const db = getDb();
  const row = db.prepare('SELECT public_worktree_id FROM tasks WHERE id = ?').get(id) as
    | { public_worktree_id: string }
    | undefined;
  const worktreeId = row
    ? resolveCanonicalWorktree(checkout.path, row.public_worktree_id)?.id ?? row.public_worktree_id
    : undefined;
  db.prepare(`
    UPDATE tasks
    SET public_worktree_id = COALESCE(?, public_worktree_id),
        worktree_branch = ?, worktree_path = ?,
        creation_scope_worktree_id = CASE
          WHEN creation_scope_worktree_id IS NULL THEN ?
          ELSE creation_scope_worktree_id
        END,
        creation_scope_branch = CASE
          WHEN creation_scope_worktree_id IS NULL THEN ?
          ELSE creation_scope_branch
        END,
        start_point = COALESCE(start_point, ?),
        updated_at = ?
    WHERE id = ?
  `).run(
    worktreeId ?? null,
    checkout.branch,
    checkout.path,
    checkout.creationScope?.originWorktreeId ?? null,
    checkout.creationScope?.branch ?? null,
    checkout.startPoint ?? null,
    now,
    id,
  );
}

/**
 * Update task fields. Only provided fields are updated.
 */
export function updateTask(
  id: string,
  patch: Partial<Pick<TaskRow, 'title' | 'collection_id' | 'workflow_status' | 'worktree_branch' | 'archived' | 'archived_at' | 'worktree_deleted_at' | 'summary' | 'sort_order'>>
): void {
  const db = getDb();
  const sets: string[] = [];
  const values: unknown[] = [];
  const now = new Date().toISOString();

  if (patch.title !== undefined) { sets.push('title = ?'); values.push(patch.title); }
  if (patch.collection_id !== undefined) { sets.push('collection_id = ?'); values.push(patch.collection_id); }
  if (patch.workflow_status !== undefined) { sets.push('workflow_status = ?'); values.push(patch.workflow_status); }
  if (patch.worktree_branch !== undefined) { sets.push('worktree_branch = ?'); values.push(patch.worktree_branch); }
  if (patch.archived !== undefined) { sets.push('archived = ?'); values.push(patch.archived); }
  if (patch.archived_at !== undefined) { sets.push('archived_at = ?'); values.push(patch.archived_at); }
  if (patch.worktree_deleted_at !== undefined) { sets.push('worktree_deleted_at = ?'); values.push(patch.worktree_deleted_at); }
  if (patch.summary !== undefined) { sets.push('summary = ?'); values.push(patch.summary); }
  if (patch.sort_order !== undefined) { sets.push('sort_order = ?'); values.push(patch.sort_order); }

  if (sets.length === 0) return;

  sets.push('updated_at = ?');
  values.push(now);
  values.push(id);

  db.transaction(() => {
    db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...values);

    if (patch.collection_id !== undefined) {
      db.prepare('UPDATE sessions SET collection_id = ?, updated_at = ? WHERE task_id = ?')
        .run(patch.collection_id ?? null, now, id);
    }
  })();
}

/**
 * Move managed worktree tasks from Todo to Doing once a real file diff exists.
 * Existing non-Todo states are left untouched.
 */
export function promoteTodoTasksToInProgress(ids: string[]): string[] {
  const uniqueIds = Array.from(
    new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0)),
  );
  if (uniqueIds.length === 0) return [];

  const db = getDb();
  const placeholders = uniqueIds.map(() => '?').join(', ');
  const rows = db.prepare(`
    SELECT id
    FROM tasks
    WHERE id IN (${placeholders})
      AND workflow_status = 'todo'
      AND archived = 0
      AND worktree_branch IS NOT NULL
      AND worktree_branch <> ''
      AND worktree_deleted_at IS NULL
  `).all(...uniqueIds) as Array<{ id: string }>;

  const promotedIds = rows.map((row) => row.id);
  if (promotedIds.length === 0) return [];

  const updatePlaceholders = promotedIds.map(() => '?').join(', ');
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE tasks
    SET workflow_status = 'in_progress', updated_at = ?
    WHERE id IN (${updatePlaceholders})
      AND workflow_status = 'todo'
      AND archived = 0
  `).run(now, ...promotedIds);

  logger.info({ taskIds: promotedIds }, 'Auto-promoted tasks to Doing after worktree diff appeared');
  return promotedIds;
}

/** Update the stored worktree branch for a task (used when probe observes
 *  that the worktree's current HEAD has diverged from the DB value). */
export function setTaskWorktreeBranch(id: string, branch: string): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE tasks
    SET worktree_branch = ?, updated_at = ?
    WHERE id = ?
  `).run(branch, now, id);
}

export function setTaskArchived(id: string, archived: boolean): void {
  const db = getDb();
  const now = new Date().toISOString();
  const archivedAt = archived ? now : null;
  // Archiving a task hides every child session through the task's own flag, so
  // the per-session flags stay untouched in both directions. A session archived
  // on its own keeps that state across a task archive/restore round trip —
  // restoring the task must not resurrect sessions the user put away by hand.
  db.prepare(`
    UPDATE tasks
    SET archived = ?, archived_at = ?, updated_at = ?
    WHERE id = ?
  `).run(archived ? 1 : 0, archivedAt, now, id);
}

/**
 * Replace the PR status block for a task. Set `unsupported` when the task's
 * worktree cannot be synced (no GitHub origin / gh missing) so the UI can
 * hide "pending PR" affordances. Returns the workflow state only when the
 * Task still exists, is unarchived, and the transaction converged it.
 */
export function setTaskPrStatus(
  id: string,
  input:
    | { unsupported: true }
    | {
        unsupported: false;
        prStatus: TaskPrStatus | null;
        remoteBranchExists?: boolean;
        /** Successful current-PR probes also converge the Task workflow. */
        workflowStatus?: WorkflowStatus;
      }
): WorkflowStatus | undefined {
  const db = getDb();
  if (input.unsupported) {
    db.prepare(`
      UPDATE tasks
      SET pr_number = NULL,
          pr_url = NULL,
          pr_state = NULL,
          pr_merged_at = NULL,
          pr_last_synced = ?,
          pr_unsupported = 1,
          remote_branch_exists = NULL,
          pr_head_ref_oid = NULL,
          pr_relation = NULL,
          pr_status_known = 0
      WHERE id = ?
    `).run(new Date().toISOString(), id);
    return undefined;
  }

  return db.transaction((): WorkflowStatus | undefined => {
    const remoteFlag =
      input.remoteBranchExists === undefined ? null : input.remoteBranchExists ? 1 : 0;
    const pr = input.prStatus;
    if (pr === null) {
      db.prepare(`
        UPDATE tasks
        SET pr_number = NULL,
            pr_url = NULL,
            pr_state = NULL,
            pr_merged_at = NULL,
            pr_last_synced = ?,
            pr_unsupported = 0,
            remote_branch_exists = ?,
            pr_head_ref_oid = NULL,
            pr_relation = NULL,
            pr_status_known = 1
        WHERE id = ?
      `).run(new Date().toISOString(), remoteFlag, id);
    } else {
      db.prepare(`
        UPDATE tasks
        SET pr_number = ?,
            pr_url = ?,
            pr_state = ?,
            pr_merged_at = ?,
            pr_last_synced = ?,
            pr_unsupported = 0,
            remote_branch_exists = ?,
            pr_head_ref_oid = ?,
            pr_relation = ?,
            pr_status_known = 1
        WHERE id = ?
      `).run(
        pr.number,
        pr.url,
        pr.state,
        pr.mergedAt ?? null,
        pr.lastSynced,
        remoteFlag,
        pr.headRefOid ?? null,
        pr.relation,
        id,
      );
    }

    if (input.workflowStatus !== undefined) {
      db.prepare(`
        UPDATE tasks
        SET workflow_status = ?, updated_at = ?
        WHERE id = ?
          AND archived = 0
          AND workflow_status <> ?
      `).run(
        input.workflowStatus,
        new Date().toISOString(),
        id,
        input.workflowStatus,
      );
      const workflow = db.prepare(`
        SELECT workflow_status
        FROM tasks
        WHERE id = ? AND archived = 0
      `).get(id) as { workflow_status: string } | undefined;
      return workflow?.workflow_status === input.workflowStatus
        ? input.workflowStatus
        : undefined;
    }
    return undefined;
  })();
}

/** Preserve the last displayable PR while making creation fail closed. */
export function markTaskPrStatusUnknown(id: string): void {
  getDb().prepare(`
    UPDATE tasks
    SET pr_unsupported = 0,
        pr_status_known = 0
    WHERE id = ?
  `).run(id);
}

export interface TaskPrSyncContext {
  id: string;
  branch: string | null;
  workDir: string | null;
  wasUnsupported: boolean;
  prStatusKnown: boolean;
  prStatus?: TaskPrStatus;
  remoteBranchExists?: boolean;
  workflowStatus: WorkflowStatus;
}

/** Read everything task-pr-sync needs for a single task in one query. */
export function getTaskPrSyncContext(id: string): TaskPrSyncContext | null {
  const db = getDb();
  const row = db.prepare(`
    SELECT
      tasks.id AS id,
      tasks.worktree_branch AS worktree_branch,
      tasks.pr_unsupported AS pr_unsupported,
      tasks.pr_number AS pr_number,
      tasks.pr_url AS pr_url,
      tasks.pr_state AS pr_state,
      tasks.pr_merged_at AS pr_merged_at,
      tasks.pr_last_synced AS pr_last_synced,
      tasks.remote_branch_exists AS remote_branch_exists,
      tasks.pr_head_ref_oid AS pr_head_ref_oid,
      tasks.pr_relation AS pr_relation,
      tasks.pr_status_known AS pr_status_known,
      tasks.workflow_status AS workflow_status,
      ${PARENT_FIRST_WORKTREE_PATH_SQL} AS work_dir
    FROM tasks
    WHERE tasks.id = ?
  `).get(id) as (Pick<TaskRow, 'id' | 'worktree_branch' | 'pr_unsupported' | 'pr_number' | 'pr_url' | 'pr_state' | 'pr_merged_at' | 'pr_last_synced' | 'remote_branch_exists' | 'pr_head_ref_oid' | 'pr_relation' | 'pr_status_known' | 'workflow_status'> & { work_dir: string | null }) | undefined;
  if (!row) return null;

  const prStatus = readPrStatusFromRow(row);

  return {
    id: row.id,
    branch: row.worktree_branch,
    workDir: row.work_dir,
    wasUnsupported: !!row.pr_unsupported,
    prStatusKnown: !!row.pr_status_known,
    prStatus,
    remoteBranchExists:
      row.remote_branch_exists === null || row.remote_branch_exists === undefined
        ? undefined
        : !!row.remote_branch_exists,
    workflowStatus: row.workflow_status as WorkflowStatus,
  };
}

/** Fetch every task that could potentially have PR sync (has a branch, not archived). */
export function getTasksEligibleForPrSync(): Array<Pick<TaskRow, 'id' | 'project_id' | 'worktree_branch' | 'pr_unsupported'> & { work_dir: string | null }> {
  const db = getDb();
  const rows = db.prepare(`
    SELECT
      tasks.id AS id,
      tasks.project_id AS project_id,
      tasks.worktree_branch AS worktree_branch,
      tasks.pr_unsupported AS pr_unsupported,
      ${PARENT_FIRST_WORKTREE_PATH_SQL} AS work_dir
    FROM tasks
    WHERE tasks.archived = 0
      AND tasks.worktree_branch IS NOT NULL
      AND tasks.worktree_deleted_at IS NULL
  `).all() as Array<{
    id: string;
    project_id: string;
    worktree_branch: string | null;
    pr_unsupported: number;
    work_dir: string | null;
  }>;
  return rows;
}

export function setTaskWorktreeDeletedAt(id: string, deletedAt: string): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare(`
      UPDATE tasks
      SET worktree_deleted_at = ?, updated_at = ?
      WHERE id = ?
    `).run(deletedAt, deletedAt, id);
    db.prepare(`
      UPDATE sessions
      SET worktree_deleted_at = ?, updated_at = ?
      WHERE task_id = ? AND deleted = 0
    `).run(deletedAt, deletedAt, id);
  })();
}

/**
 * Delete a task and any remaining child session rows.
 * API callers should delete live child sessions through the session
 * orchestrator first so processes, histories, and managed worktrees are
 * cleaned up before this DB-level fallback runs.
 */
export function deleteTask(id: string): { deletedSessionCount: number } {
  const db = getDb();
  return db.transaction(() => {
    const deleteSessionsResult = db.prepare(
      'DELETE FROM sessions WHERE task_id = ?'
    ).run(id);
    db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
    logger.info({ taskId: id, deletedSessionCount: deleteSessionsResult.changes }, 'Task deleted');
    return { deletedSessionCount: deleteSessionsResult.changes };
  })();
}

/**
 * Get the parent task for a session by session ID.
 */
export function getTaskBySessionId(
  sessionId: string,
  activeSessionIds: Set<string> = new Set()
): TaskEntity | undefined {
  const db = getDb();
  const row = db.prepare(`
    SELECT t.* FROM tasks t
    JOIN sessions s ON s.task_id = t.id
    WHERE s.id = ? AND s.deleted = 0
  `).get(sessionId) as TaskRow | undefined;
  if (!row) return undefined;
  return mapRowToEntity(
    row,
    loadTaskSessions(
      row.id,
      activeSessionIds,
    ),
  );
}

/**
 * The task that owns a worktree, found by the directory itself.
 *
 * Preparation status belongs to the task, but what an agent about to be spawned
 * knows is where it will run. A worktree is only ever backed by one task, so
 * the directory names it unambiguously.
 */
export function findTaskIdForWorktree(workDir: string): string | null {
  const db = getDb();
  const row = db.prepare(`
    SELECT tasks.id AS task_id
    FROM tasks
    WHERE ${PARENT_FIRST_WORKTREE_PATH_SQL} = ?
    LIMIT 1
  `).get(workDir) as { task_id: string } | undefined;
  if (row) return row.task_id;

  // A Windows server stores canonical Worktree roots as UNC while an existing
  // WSL Session may still report `/home/...`. Exact SQL remains the hot path;
  // the fallback only runs when the spellings differ.
  const candidates = db.prepare(`
    SELECT tasks.id AS task_id, ${PARENT_FIRST_WORKTREE_PATH_SQL} AS work_dir
    FROM tasks
    WHERE ${PARENT_FIRST_WORKTREE_PATH_SQL} IS NOT NULL
    ORDER BY tasks.created_at, tasks.id
  `).all() as Array<{ task_id: string; work_dir: string }>;
  return candidates.find((candidate) =>
    areCrossEnvironmentFilesystemPathsEquivalent(candidate.work_dir, workDir)
  )?.task_id ?? null;
}

/**
 * Reorder tasks by setting sort_order based on the given ID array order.
 */
export function reorderTasks(orderedIds: string[]): void {
  const db = getDb();
  const stmt = db.prepare('UPDATE tasks SET sort_order = ? WHERE id = ?');
  db.transaction(() => {
    orderedIds.forEach((id, idx) => stmt.run(idx, id));
  })();
}

/**
 * Check if a task exists by ID.
 */
export function taskExists(id: string): boolean {
  const row = getDb()
    .prepare('SELECT 1 FROM tasks WHERE id = ?')
    .get(id);
  return row !== undefined;
}
