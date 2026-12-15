import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-title-change-'));
process.env.TESSERA_DATA_DIR = dir;
process.env.TESSERA_PRODUCTION_DB = '1';
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

type Sent = { userId: string; message: Record<string, unknown> };

async function setup(t: test.TestContext) {
  const [{ initDatabase }, { registerProject }, sessions, { wsServer }, progress, renamer] = await Promise.all([
    import('../src/lib/db/database'),
    import('../src/lib/db/projects'),
    import('../src/lib/db/sessions'),
    import('../src/lib/ws/server'),
    import('../src/lib/control/session-progress'),
    import('../src/lib/control/session-renamer'),
  ]);
  await initDatabase();
  registerProject('title-project', dir, 'Title project', 'claude-code');
  const sent: Sent[] = [];
  t.mock.method(wsServer, 'sendToUser', (userId: string, message: Record<string, unknown>) => {
    sent.push({ userId, message });
    return 1;
  });
  return { sessions, progress, renamer, sent };
}

test('a progress update that changes the title announces the old and new title as an agent change', async (t) => {
  const { sessions, progress, sent } = await setup(t);
  sessions.createSession('title-progress', 'title-project', 'Original', 'claude-code');

  progress.accessSessionProgress('title-progress', 'u', { title: 'Search fix', purpose: 'Repair search' });

  assert.equal(sessions.getSession('title-progress')?.title, 'Search fix');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].userId, 'u');
  assert.equal(sent[0].message.type, 'session_mutated');
  assert.deepEqual(sent[0].message.titleChange, { previousTitle: 'Original', title: 'Search fix', source: 'agent' });
});

test('progress updates that keep the same title emit no mutation, so no toast', async (t) => {
  const { sessions, progress, sent } = await setup(t);
  sessions.createSession('title-same', 'title-project', 'Same', 'claude-code');

  progress.accessSessionProgress('title-same', 'u', { title: 'Same', progress: 'Started' });
  progress.accessSessionProgress('title-same', 'u', { progress: 'No title in this patch' });

  assert.deepEqual(sent, []);
});

test('a pinned title ignores the agent title and emits nothing', async (t) => {
  const { sessions, progress, sent } = await setup(t);
  sessions.createSession('title-pinned', 'title-project', 'Pinned', 'claude-code');
  sessions.updateSession('title-pinned', { has_custom_title: 1 });

  progress.accessSessionProgress('title-pinned', 'u', { title: 'Agent wants this', progress: 'Working' });

  assert.equal(sessions.getSession('title-pinned')?.title, 'Pinned');
  assert.deepEqual(sent, []);
});

test('CLI rename announces the change only when the title really changes', async (t) => {
  const { sessions, renamer, sent } = await setup(t);
  sessions.createSession('title-rename', 'title-project', 'Before', 'claude-code');
  const control = renamer.createDatabaseControlSessionRenamer({ userId: 'u' });

  await control.rename('title-rename', 'After');
  await control.rename('title-rename', 'After');

  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].message.titleChange, { previousTitle: 'Before', title: 'After', source: 'agent' });
  assert.equal('titleChange' in sent[1].message, false);
});
