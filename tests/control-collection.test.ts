import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runControlCli } from './helpers/control-cli-runner';

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tessera-control-collection-'));
process.env.TESSERA_DATA_DIR = path.join(testRoot, 'data');
process.env.TESSERA_PRODUCTION_DB = '1';

const USER_ID = 'control-collection-test-user';
const PACKAGE_VERSION = JSON.parse(fs.readFileSync('package.json', 'utf8')).version as string;

test.after(async () => {
  const { markServerShuttingDown } = await import('@/lib/server-lifecycle');
  const { terminalManager } = await import('@/lib/terminal/shared-terminal-manager');
  const { processManager } = await import('@/lib/cli/process-manager');
  markServerShuttingDown();
  await terminalManager.shutdownAll();
  await processManager.cleanup();
  fs.rmSync(testRoot, { recursive: true, force: true });
});

interface Envelope {
  ok: boolean;
  apiVersion?: number;
  data?: any;
  error?: { code: string; message: string; details: Record<string, any> };
}

async function startRuntime(t: test.TestContext) {
  const [database, projects, settings, defaults, collections, sessions, webSocket, svc] = await Promise.all([
    import('@/lib/db/database'),
    import('@/lib/db/projects'),
    import('@/lib/settings/manager'),
    import('@/lib/settings/defaults'),
    import('@/lib/db/collections'),
    import('@/lib/db/sessions'),
    import('@/lib/ws/server'),
    import('@/lib/control/service'),
  ]);
  const [controlProjects, controlWorktrees, controlCollections, mover, creator, httpHandler, descriptor, archiver] = await Promise.all([
    import('@/lib/control/database-project-source'),
    import('@/lib/control/database-worktree-source'),
    import('@/lib/control/database-collection-source'),
    import('@/lib/control/worktree-collection-mover'),
    import('@/lib/control/worktree-creator'),
    import('@/lib/control/http-handler'),
    import('@/lib/control/runtime-descriptor'),
    import('@/lib/control/archiver'),
  ]);
  await database.initDatabase();

  const managedRoot = path.join(testRoot, 'managed');
  await settings.SettingsManager.save(USER_ID, {
    ...defaults.DEFAULT_SETTINGS,
    agentEnvironment: 'wsl',
    managedWorktreePathTemplate: path.join(managedRoot, '{branchName}'),
    lastModified: new Date().toISOString(),
  });

  const messages: Array<Record<string, unknown>> = [];
  t.mock.method(webSocket.wsServer, 'sendToUser', (userId: string, message: Record<string, unknown>) => {
    messages.push({ userId, ...message });
    return 1;
  });

  let handler: ReturnType<typeof httpHandler.createControlHttpHandler> | undefined;
  const server = http.createServer((request, response) => {
    if (!handler) { response.writeHead(503).end(); return; }
    void handler(request, response).then((handled) => { if (!handled) response.writeHead(404).end(); });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const runtime = await descriptor.publishRuntimeDescriptor({
    appVersion: PACKAGE_VERSION,
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    runtimeDirectory: path.join(testRoot, `runtime-${Math.random().toString(16).slice(2)}`),
  });
  handler = httpHandler.createControlHttpHandler({
    descriptor: runtime.descriptor,
    service: svc.createControlService({
      appVersion: PACKAGE_VERSION,
      runtimeId: runtime.descriptor.runtimeId,
      projects: controlProjects.createDatabaseControlProjectSource(),
      worktrees: controlWorktrees.createDatabaseControlWorktreeSource(),
      worktreeCreator: creator.createDatabaseControlWorktreeCreator({ userId: USER_ID }),
      collections: controlCollections.createDatabaseControlCollectionSource(),
      worktreeCollectionMover: mover.createDatabaseControlWorktreeCollectionMover({ userId: USER_ID }),
      archiver: archiver.createDatabaseControlArchiver({ userId: USER_ID }),
    }),
  });

  const cli = async (args: string[], env: Record<string, string> = {}) => {
    const result = await runControlCli(
      [...args, '--json', '--control-descriptor', runtime.path],
      { envOverrides: env },
    );
    return { code: result.code, body: JSON.parse(result.stdout) as Envelope };
  };
  const human = (args: string[]) => runControlCli([...args, '--control-descriptor', runtime.path]);
  return {
    projects, collections, sessions, cli, human, messages, managedRoot,
    getDb: database.getDb,
    async close() {
      await runtime.cleanup();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

type Runtime = Awaited<ReturnType<typeof startRuntime>>;

test('collection list returns only the selected Project Collections in display order', async (t) => {
  const rt = await startRuntime(t);
  try {
    const repo = createRepository('list-a');
    const other = createRepository('list-b');
    const empty = createRepository('list-empty');
    rt.projects.registerProject(repo, repo, 'A');
    rt.projects.registerProject(other, other, 'B');
    rt.projects.registerProject(empty, empty, 'Empty');
    rt.collections.createCollection('col_bbbb0002', repo, 'Second', '#222222', 1);
    rt.collections.createCollection('col_aaaa0001', repo, 'First', '#111111', 0);
    rt.collections.createCollection('col_cccc0003', other, 'Foreign', '#333333', 0);

    const byProject = await rt.cli(['collection', 'list', '--project', repo]);
    assert.equal(byProject.code, 0);
    assert.deepEqual(byProject.body, {
      ok: true,
      apiVersion: 1,
      data: {
        projectId: repo,
        collections: [
          { collectionId: 'col_aaaa0001', label: 'First', color: '#111111' },
          { collectionId: 'col_bbbb0002', label: 'Second', color: '#222222' },
        ],
      },
    });

    const current = await rt.cli(['collection', 'list', '--current'], { TESSERA_PROJECT_ID: repo });
    assert.deepEqual(current.body.data, byProject.body.data);

    const none = await rt.cli(['collection', 'list', '--project', empty]);
    assert.deepEqual(none.body.data, { projectId: empty, collections: [] });

    const text = await rt.human(['collection', 'list', '--project', repo]);
    assert.equal(text.code, 0);
    assert.equal(text.stdout, 'col_aaaa0001\tFirst\t#111111\ncol_bbbb0002\tSecond\t#222222\n');

    const missing = await rt.cli(['collection', 'list', '--project', path.join(testRoot, 'nope')]);
    assert.equal(missing.code, 1);
    assert.equal(missing.body.error?.code, 'PROJECT_NOT_FOUND');
    const noContext = await rt.cli(['collection', 'list', '--current']);
    assert.equal(noContext.code, 1);
    assert.equal(noContext.body.error?.code, 'CALLER_CONTEXT_UNAVAILABLE');

    for (const args of [
      ['collection', 'list'],
      ['collection', 'list', '--current', '--project', repo],
      ['collection', 'list', '--project'],
      ['collection', 'list', '--bogus'],
    ]) {
      const bad = await rt.cli(args);
      assert.equal(bad.code, 2, args.join(' '));
      assert.equal(bad.body.error?.code, 'INVALID_USAGE');
    }
  } finally {
    await rt.close();
  }
});

test('worktree create --collection stores the Collection and a wrong ID creates nothing', async (t) => {
  const rt = await startRuntime(t);
  try {
    const repo = createRepository('create-a');
    const other = createRepository('create-b');
    rt.projects.registerProject(repo, repo, 'A');
    rt.projects.registerProject(other, other, 'B');
    rt.collections.createCollection('col_2aaa0001', repo, 'Mine', '#111111', 0);
    rt.collections.createCollection('col_2bbb0002', other, 'Theirs', '#222222', 0);

    const plain = await rt.cli(['worktree', 'create', '--project', repo, '-b', 'feature/plain', 'main']);
    assert.equal(plain.code, 0, JSON.stringify(plain.body));
    assert.equal(plain.body.data.collectionId, null);

    rt.messages.length = 0;
    const created = await rt.cli([
      'worktree', 'create', '--project', repo, '-b', 'feature/in-collection', 'main',
      '--collection', 'col_2aaa0001',
    ]);
    assert.equal(created.code, 0, JSON.stringify(created.body));
    assert.equal(created.body.data.collectionId, 'col_2aaa0001');
    const worktreeId = created.body.data.worktreeId as string;
    assert.equal(taskRow(rt, worktreeId).collection_id, 'col_2aaa0001');
    assert.equal(rt.messages.some((message) => (
      message.userId === USER_ID && message.type === 'task_mutated'
      && message.kind === 'created' && message.projectId === repo
    )), true);

    const shown = await rt.cli(['worktree', 'show', worktreeId]);
    assert.equal(shown.body.data.collectionId, 'col_2aaa0001');
    const listed = await rt.cli(['worktree', 'list', '--project', repo]);
    const byBranch = Object.fromEntries(
      (listed.body.data.worktrees as Array<{ branch: string; collectionId: string | null }>)
        .map((worktree) => [worktree.branch, worktree.collectionId]),
    );
    assert.deepEqual(byBranch, { 'feature/plain': null, 'feature/in-collection': 'col_2aaa0001' });

    const taskCount = () => (rt.getDb().prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n;
    for (const [branch, collectionId] of [
      ['feature/unknown-collection', 'col_deadbeef'],
      ['feature/foreign-collection', 'col_2bbb0002'],
    ]) {
      const before = taskCount();
      rt.messages.length = 0;
      const failed = await rt.cli([
        'worktree', 'create', '--project', repo, '-b', branch, 'main', '--collection', collectionId,
      ]);
      assert.equal(failed.code, 1, branch);
      assert.equal(failed.body.error?.code, 'COLLECTION_NOT_FOUND');
      assert.equal(failed.body.error?.details.collectionId, collectionId);
      assert.equal(taskCount(), before);
      assert.equal(rt.messages.length, 0);
      assert.equal(hasBranch(repo, branch), false);
      assert.equal(fs.existsSync(path.join(rt.managedRoot, branch)), false);
    }

    for (const args of [
      ['--collection'],
      ['--collection', 'col_a', '--collection', 'col_b'],
    ]) {
      const bad = await rt.cli(['worktree', 'create', '--project', repo, '-b', 'feature/bad', 'main', ...args]);
      assert.equal(bad.code, 2, args.join(' '));
      assert.equal(bad.body.error?.code, 'INVALID_USAGE');
    }
  } finally {
    await rt.close();
  }
});

test('worktree archive hides a Worktree with its Sessions and unarchive brings them back', async (t) => {
  const rt = await startRuntime(t);
  try {
    const repo = createRepository('archive-a');
    rt.projects.registerProject(repo, repo, 'A');
    const created = await rt.cli(['worktree', 'create', '--project', repo, '-b', 'feature/archive', 'main']);
    assert.equal(created.code, 0, JSON.stringify(created.body));
    const { worktreeId, path: worktreePath } = created.body.data as { worktreeId: string; path: string };
    const taskId = taskRow(rt, worktreeId).id;
    rt.sessions.createSession('s-archive-1', repo, 'First', 'claude-code', { taskId });
    const archivedAt = () => (rt.getDb()
      .prepare('SELECT archived_at FROM tasks WHERE id = ?').get(taskId) as { archived_at: string | null }).archived_at;
    const listed = async () => (await rt.cli(['worktree', 'list', '--project', repo])).body.data.worktrees
      .some((worktree: { worktreeId: string }) => worktree.worktreeId === worktreeId);

    rt.messages.length = 0;
    const archived = await rt.cli(['worktree', 'archive', worktreeId]);
    assert.deepEqual(archived, {
      code: 0, body: { ok: true, apiVersion: 1, data: { worktreeId, archived: true } },
    });
    assert.deepEqual(
      rt.messages.map(({ type, taskId: id, archived: state }) => ({ type, id, state })),
      [{ type: 'task_mutated', id: taskId, state: true }, { type: 'session_mutated', id: taskId, state: true }],
    );
    assert.equal(await listed(), false);
    assert.equal(fs.existsSync(worktreePath), true);

    // Repeating succeeds without restarting the retention clock or notifying windows.
    const firstArchivedAt = archivedAt();
    rt.messages.length = 0;
    assert.equal((await rt.human(['worktree', 'archive', worktreeId])).stdout, `Archived Worktree ${worktreeId}\n`);
    assert.equal(archivedAt(), firstArchivedAt);
    assert.equal(rt.messages.length, 0);

    const child = await rt.cli(['session', 'unarchive', 's-archive-1']);
    assert.equal(child.body.error?.code, 'SESSION_ARCHIVE_CONFLICT');

    assert.equal((await rt.human(['worktree', 'unarchive', worktreeId])).stdout, `Restored Worktree ${worktreeId}\n`);
    assert.equal(await listed(), true);

    rt.sessions.updateSession('s-archive-1', { archived: 1, archived_at: new Date().toISOString() });
    const restored = await rt.cli(['session', 'unarchive', 's-archive-1']);
    assert.deepEqual(restored.body.data, { sessionId: 's-archive-1', archived: false });
    assert.equal(rt.sessions.getSession('s-archive-1')?.archived, 0);

    await rt.cli(['worktree', 'archive', worktreeId]);
    fs.rmSync(worktreePath, { recursive: true, force: true });
    assert.equal((await rt.cli(['worktree', 'unarchive', worktreeId])).body.error?.code, 'WORKTREE_UNAVAILABLE');

    for (const action of ['archive', 'unarchive']) {
      assert.equal((await rt.cli(['worktree', action, 'wt_missing'])).body.error?.code, 'WORKTREE_NOT_FOUND');
      assert.equal((await rt.cli(['worktree', action])).code, 2);
      assert.equal((await rt.cli(['worktree', action, worktreeId, '--bogus'])).code, 2);
    }
    assert.equal((await rt.cli(['session', 'unarchive', 'missing'])).body.error?.code, 'SESSION_NOT_FOUND');
  } finally {
    await rt.close();
  }
});

test('worktree move puts a Worktree and its Sessions into a Collection or takes them out', async (t) => {
  const rt = await startRuntime(t);
  try {
    const repo = createRepository('move-a');
    const other = createRepository('move-b');
    rt.projects.registerProject(repo, repo, 'A');
    rt.projects.registerProject(other, other, 'B');
    rt.collections.createCollection('col_3aaa0001', repo, 'One', '#111111', 0);
    rt.collections.createCollection('col_3aaa0002', repo, 'Two', '#222222', 1);
    rt.collections.createCollection('col_3bbb0001', other, 'Foreign', '#333333', 0);

    const created = await rt.cli(['worktree', 'create', '--project', repo, '-b', 'feature/move', 'main']);
    assert.equal(created.code, 0, JSON.stringify(created.body));
    const worktreeId = created.body.data.worktreeId as string;
    const taskId = taskRow(rt, worktreeId).id;
    rt.sessions.createSession('s-move-1', repo, 'First', 'claude-code', { taskId });
    rt.sessions.createSession('s-move-2', repo, 'Second', 'codex', { taskId });
    const sessionCollections = () => ['s-move-1', 's-move-2']
      .map((id) => rt.sessions.getSession(id)?.collection_id ?? null);

    rt.messages.length = 0;
    const moved = await rt.cli(['worktree', 'move', worktreeId, '--collection', 'col_3aaa0001']);
    assert.deepEqual(moved, {
      code: 0,
      body: { ok: true, apiVersion: 1, data: { worktreeId, collectionId: 'col_3aaa0001' } },
    });
    assert.equal(taskRow(rt, worktreeId).collection_id, 'col_3aaa0001');
    assert.deepEqual(sessionCollections(), ['col_3aaa0001', 'col_3aaa0001']);
    assert.deepEqual(rt.messages, [{
      userId: USER_ID, type: 'task_mutated', kind: 'updated', projectId: repo, taskId,
    }]);
    assert.equal((await rt.cli(['worktree', 'show', worktreeId])).body.data.collectionId, 'col_3aaa0001');

    const again = await rt.cli(['worktree', 'move', worktreeId, '--collection', 'col_3aaa0002']);
    assert.equal(again.body.data.collectionId, 'col_3aaa0002');
    assert.deepEqual(sessionCollections(), ['col_3aaa0002', 'col_3aaa0002']);

    for (const collectionId of ['col_3bbb0001', 'col_deadbeef']) {
      rt.messages.length = 0;
      const failed = await rt.cli(['worktree', 'move', worktreeId, '--collection', collectionId]);
      assert.equal(failed.code, 1, collectionId);
      assert.equal(failed.body.error?.code, 'COLLECTION_NOT_FOUND');
      assert.equal(taskRow(rt, worktreeId).collection_id, 'col_3aaa0002');
      assert.deepEqual(sessionCollections(), ['col_3aaa0002', 'col_3aaa0002']);
      assert.equal(rt.messages.length, 0);
    }

    const missing = await rt.cli(['worktree', 'move', 'wt_missing', '--collection', 'col_3aaa0001']);
    assert.equal(missing.code, 1);
    assert.equal(missing.body.error?.code, 'WORKTREE_NOT_FOUND');
    const missingRemove = await rt.cli(['worktree', 'move', 'wt_missing', '--no-collection']);
    assert.equal(missingRemove.body.error?.code, 'WORKTREE_NOT_FOUND');

    const text = await rt.human(['worktree', 'move', worktreeId, '--collection', 'col_3aaa0001']);
    assert.equal(text.stdout, `Moved Worktree ${worktreeId} to Collection col_3aaa0001\n`);

    rt.messages.length = 0;
    const removed = await rt.cli(['worktree', 'move', worktreeId, '--no-collection']);
    assert.deepEqual(removed.body.data, { worktreeId, collectionId: null });
    assert.equal(taskRow(rt, worktreeId).collection_id, null);
    assert.deepEqual(sessionCollections(), [null, null]);
    assert.equal(rt.messages.length, 1);
    assert.equal((await rt.cli(['worktree', 'show', worktreeId])).body.data.collectionId, null);

    for (const args of [
      ['worktree', 'move', worktreeId],
      ['worktree', 'move', worktreeId, '--collection', 'col_3aaa0001', '--no-collection'],
      ['worktree', 'move', worktreeId, '--collection'],
      ['worktree', 'move', worktreeId, '--collection', 'col_a', '--collection', 'col_b'],
      ['worktree', 'move', worktreeId, '--no-collection', '--no-collection'],
      ['worktree', 'move', worktreeId, '--bogus'],
      ['worktree', 'move', '--collection', 'col_3aaa0001'],
    ]) {
      const bad = await rt.cli(args);
      assert.equal(bad.code, 2, args.join(' '));
      assert.equal(bad.body.error?.code, 'INVALID_USAGE');
    }
    assert.equal(taskRow(rt, worktreeId).collection_id, null);
  } finally {
    await rt.close();
  }
});

test('Collection IDs that were deleted after assignment are reported as no Collection', async (t) => {
  const rt = await startRuntime(t);
  try {
    const repo = createRepository('deleted-a');
    rt.projects.registerProject(repo, repo, 'A');
    rt.collections.createCollection('col_4aaa0001', repo, 'Gone soon', '#111111', 0);
    const created = await rt.cli([
      'worktree', 'create', '--project', repo, '-b', 'feature/orphan', 'main', '--collection', 'col_4aaa0001',
    ]);
    const worktreeId = created.body.data.worktreeId as string;
    rt.getDb().prepare('DELETE FROM collections WHERE id = ?').run('col_4aaa0001');
    assert.equal((await rt.cli(['worktree', 'show', worktreeId])).body.data.collectionId, null);
    const listed = await rt.cli(['worktree', 'list', '--project', repo]);
    assert.equal(listed.body.data.worktrees[0].collectionId, null);
  } finally {
    await rt.close();
  }
});

function taskRow(rt: Runtime, worktreeId: string): { id: string; collection_id: string | null } {
  return rt.getDb()
    .prepare('SELECT id, collection_id FROM tasks WHERE public_worktree_id = ?')
    .get(worktreeId) as { id: string; collection_id: string | null };
}

function createRepository(label: string): string {
  const repository = path.join(testRoot, label, 'repository');
  fs.mkdirSync(repository, { recursive: true });
  git(repository, ['init']);
  git(repository, ['config', 'user.email', 'test@example.com']);
  git(repository, ['config', 'user.name', 'Tessera Test']);
  fs.writeFileSync(path.join(repository, 'file.txt'), 'start\n');
  git(repository, ['add', 'file.txt']);
  git(repository, ['commit', '-m', 'start']);
  git(repository, ['branch', '-M', 'main']);
  return repository;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function hasBranch(repository: string, branch: string): boolean {
  try {
    git(repository, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}
