import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOriginProjectRepresentation,
  originProjectContainsRunningSession,
} from '@/lib/projects/origin-project-representation';
import {
  createProjectTaskProjectionPreloader,
  getProjectIdsMissingTaskProjection,
  loadProjectTaskProjectionsSequentially,
} from '@/lib/tasks/project-task-projection-loading';
import type { ProjectGroup, UnifiedSession } from '@/types/chat';
import type { TaskEntity } from '@/types/task-entity';

const timestamp = '2026-08-09T00:00:00.000Z';

function session(
  id: string,
  projectDir: string,
  originProjectId: string,
  isRunning = false,
): UnifiedSession {
  return {
    id,
    title: id,
    projectDir,
    originProjectId,
    isRunning,
    status: isRunning ? 'running' : 'completed',
    lastModified: timestamp,
    createdAt: timestamp,
    archived: false,
    sortOrder: 0,
  };
}

function project(id: string, sessions: UnifiedSession[]): ProjectGroup {
  return {
    encodedDir: id,
    displayName: id,
    decodedPath: `/repo/${id}`,
    isCurrent: false,
    sessions,
    totalSessions: sessions.length,
    allLoaded: true,
    loadedCount: sessions.length,
    nextCursor: null,
    loadBatchIndex: 0,
  };
}

function task(id: string, projectId: string, sessions: TaskEntity['sessions'] = []): TaskEntity {
  return {
    id,
    projectId,
    projectViewId: projectId,
    title: id,
    workflowStatus: 'todo',
    sortOrder: 0,
    sessions,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

test('global representation keeps canonical items only at their origin Project', () => {
  const shared = session('shared', 'project-c', 'project-a');
  const projects = [
    project('project-a', [session('direct-a', 'project-a', 'project-a')]),
    project('project-c', [shared, session('direct-c', 'project-c', 'project-c')]),
  ];
  const linked = task('linked-c', 'project-a', [
    {
      id: 'shared',
      originProjectId: 'project-a',
      title: 'shared',
      lastModified: timestamp,
      isRunning: true,
      sortOrder: 0,
    },
    {
      id: 'direct-c',
      originProjectId: 'project-c',
      title: 'direct-c',
      lastModified: timestamp,
      isRunning: false,
      sortOrder: 1,
    },
  ]);
  const representation = buildOriginProjectRepresentation(projects, {
    'project-a': [linked],
    'project-c': [linked],
  });

  assert.deepEqual(representation.projects.map((item) => [
    item.encodedDir,
    item.sessions.map((value) => value.id),
  ]), [
    ['project-a', ['direct-a']],
    ['project-c', ['direct-c']],
  ]);
  assert.deepEqual(representation.tasks.map((item) => item.id), ['linked-c']);
  assert.deepEqual(representation.tasks[0]?.sessions.map((item) => item.id), ['shared']);
  assert.equal(originProjectContainsRunningSession(
    representation.projects[0],
    representation.tasksByProject['project-a'] ?? [],
  ), true);
});

test('fresh global surfaces request every missing Project task projection', () => {
  const projects = [project('project-a', []), project('project-c', [])];

  assert.deepEqual(getProjectIdsMissingTaskProjection(
    projects,
    { 'project-a': true },
    {},
    new Set(),
  ), ['project-c']);
  assert.deepEqual(getProjectIdsMissingTaskProjection(projects, {}, {}, new Set()), [
    'project-a',
    'project-c',
  ]);
  assert.deepEqual(getProjectIdsMissingTaskProjection(
    projects,
    {},
    {},
    new Set(['project-a', 'project-c']),
  ), []);
});

test('All Projects loads task projections strictly in display order', async () => {
  const events: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  await loadProjectTaskProjectionsSequentially(
    ['project-a', 'project-b', 'project-c'],
    async (projectId) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      events.push(`start:${projectId}`);
      await Promise.resolve();
      events.push(`end:${projectId}`);
      inFlight -= 1;
    },
  );

  assert.equal(maxInFlight, 1);
  assert.deepEqual(events, [
    'start:project-a', 'end:project-a',
    'start:project-b', 'end:project-b',
    'start:project-c', 'end:project-c',
  ]);
});

test('All Projects preload keeps loading every Project while loading flags re-sync it', async () => {
  const projects = [project('project-a', []), project('project-b', []), project('project-c', [])];
  const loaded: Record<string, boolean> = {};
  const loading: Record<string, boolean> = {};
  const requested: string[] = [];
  let preloader: ReturnType<typeof createProjectTaskProjectionPreloader>;

  // Mirrors the sidebar effect: each loading-flag change re-runs sync.
  preloader = createProjectTaskProjectionPreloader(async (projectId) => {
    requested.push(projectId);
    loading[projectId] = true;
    preloader.sync(projects, { ...loaded }, { ...loading });
    await Promise.resolve();
    delete loading[projectId];
    loaded[projectId] = true;
    preloader.sync(projects, { ...loaded }, { ...loading });
  });

  preloader.sync(projects, loaded, loading);
  for (let i = 0; i < 10; i += 1) await Promise.resolve();

  assert.deepEqual(requested, ['project-a', 'project-b', 'project-c']);
});

test('All Projects preload stops queued loads on reset and retries after it', async () => {
  const projects = [project('project-a', []), project('project-b', [])];
  const requested: string[] = [];
  let release: () => void = () => {};
  const preloader = createProjectTaskProjectionPreloader(async (projectId) => {
    requested.push(projectId);
    await new Promise<void>((resolve) => { release = resolve; });
  });

  preloader.sync(projects, {}, {});
  preloader.reset();
  release();
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  assert.deepEqual(requested, ['project-a']);

  preloader.sync(projects, {}, {});
  release();
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  assert.deepEqual(requested, ['project-a', 'project-a', 'project-b']);
});
