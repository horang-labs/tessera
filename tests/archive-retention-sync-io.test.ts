import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tessera-retention-sync-io-'));
process.env.TESSERA_DATA_DIR = dataDir;
process.env.TESSERA_PRODUCTION_DB = '1';

function createCheckout(name: string): string {
  const dir = path.join(dataDir, name);
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), `ref: refs/heads/${name}\n`);
  return fs.realpathSync(dir);
}

let archiveService: typeof import('../src/lib/archive/archive-service');

test.before(async () => {
  const database = await import('../src/lib/db/database');
  const dbProjects = await import('../src/lib/db/projects');
  const dbTasks = await import('../src/lib/db/tasks');
  const { persistCreatedSessionRecord } = await import('../src/lib/session/session-persistence');
  archiveService = await import('../src/lib/archive/archive-service');
  await database.initDatabase();

  const projectDir = createCheckout('project');
  dbProjects.registerProject(projectDir, projectDir, 'Project');
  for (const name of ['one', 'two', 'three']) {
    const worktreePath = createCheckout(name);
    dbTasks.createTask({
      id: name, projectId: projectDir, title: name, worktreeBranch: name, worktreePath,
    });
    persistCreatedSessionRecord({
      sessionId: `session-${name}`,
      resolvedWorkDir: worktreePath,
      parentProjectId: projectDir,
      taskId: name,
      title: name,
      providerId: 'claude-code',
      worktreeManaged: true,
    });
    dbTasks.setTaskArchived(name, true);
  }
});

test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

/** Synchronous checkout reads: on a Windows server each one is a blocking WSL 9P round trip. */
async function countSyncCheckoutReads(run: () => Promise<unknown>): Promise<number> {
  let count = 0;
  const isCheckoutPath = (value: unknown) => typeof value === 'string'
    && ['project', 'one', 'two', 'three'].some((name) => value.includes(`${path.sep}${name}`));
  const { statSync, readFileSync } = fs;
  fs.statSync = new Proxy(statSync, {
    apply: (target, self, args) => {
      if (isCheckoutPath(args[0])) count += 1;
      return Reflect.apply(target, self, args);
    },
  });
  fs.readFileSync = new Proxy(readFileSync, {
    apply: (target, self, args) => {
      if (isCheckoutPath(args[0])) count += 1;
      return Reflect.apply(target, self, args);
    },
  });
  try {
    await run();
  } finally {
    fs.statSync = statSync;
    fs.readFileSync = readFileSync;
  }
  return count;
}

test('the periodic retention scan never reads checkouts synchronously', async () => {
  let candidates: Awaited<ReturnType<typeof archiveService.listExpiredArchivedWorktreeCandidates>> = [];
  const reads = await countSyncCheckoutReads(async () => {
    candidates = await archiveService.listExpiredArchivedWorktreeCandidates(0);
  });
  assert.deepEqual(candidates.map(({ id }) => id).sort(), ['one', 'three', 'two']);
  assert.equal(reads, 0);
});

test('a retention pass with nothing expired never reads checkouts synchronously', async () => {
  const reads = await countSyncCheckoutReads(async () => {
    const result = await archiveService.pruneExpiredArchivedWorktrees(365);
    assert.equal(result.attempted, 0);
    assert.equal(result.skipped, 3);
  });
  assert.equal(reads, 0);
});

test('listing Project Views and archiving a Session never read checkouts synchronously', async () => {
  const dbTasks = await import('../src/lib/db/tasks');
  const projection = await import('../src/lib/projects/project-view-projection');
  const { archiveSession } = await import('../src/lib/session/session-archive');
  dbTasks.setTaskArchived('one', false);
  try {
    // The live checkout moved to another branch than the one recorded at creation.
    fs.writeFileSync(path.join(dataDir, 'one', '.git', 'HEAD'), 'ref: refs/heads/switched\n');
    const projectId = dbTasks.getTask('one')!.projectId;
    const reads = await countSyncCheckoutReads(async () => {
      assert.deepEqual(projection.getTaskProjectViewIds('one'), [projectId]);
      const branches = await projection.loadProjectViewBranches(projectId);
      assert.deepEqual([...branches.values()].sort(), ['project', 'switched']);
      const listed = projection.getProjectViewWorktrees(projectId, new Set(), { branches });
      assert.deepEqual(listed.map(({ id }) => id), ['one']);
      const view = projection.getProjectViewProjection(projectId, { branches });
      assert.equal(view.projectWorktree?.currentBranch, 'project');
      projection.getProjectViewCreationBranches(projectId, branches);
      await archiveSession('session-one', true);
    });
    assert.equal(reads, 0);
  } finally {
    dbTasks.setTaskArchived('one', true);
  }
});

test('the Archive list still reports every Project View a restore reappears in', async () => {
  const { items } = await archiveService.listArchiveItems();
  assert.equal(items.length, 3);
  for (const item of items) assert.deepEqual(item.affectedProjectIds, [item.projectId]);
});
