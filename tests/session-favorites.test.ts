import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tessera-session-favorites-'));
process.env.TESSERA_DATA_DIR = path.join(testRoot, 'data');
process.env.TESSERA_PRODUCTION_DB = '1';

test('Favorites list starred Sessions newest first and drop archived or deleted ones', async () => {
  const database = await import('../src/lib/db/database');
  const sessions = await import('../src/lib/db/sessions');
  await database.initDatabase();
  const db = database.getDb();
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO projects (id, decoded_path, display_name, registered_at, updated_at)
    VALUES ('p1', ?, 'Favorites Project', ?, ?)
  `).run(path.join(testRoot, 'repo'), now, now);
  for (const id of ['older', 'newer', 'plain', 'archived', 'deleted']) {
    sessions.createSession(id, 'p1', `Session ${id}`, 'codex');
  }

  sessions.updateSession('older', { favorited_at: '2026-12-01T00:00:00.000Z' }, { skipTimestamp: true });
  sessions.updateSession('newer', { favorited_at: '2026-12-02T00:00:00.000Z' }, { skipTimestamp: true });
  sessions.updateSession('archived', { favorited_at: '2026-12-03T00:00:00.000Z', archived: 1 });
  sessions.updateSession('deleted', { favorited_at: '2026-12-04T00:00:00.000Z' });
  db.prepare(`UPDATE sessions SET deleted = 1 WHERE id = 'deleted'`).run();

  const favorites = sessions.listFavoriteSessions();
  assert.deepEqual(favorites.map((row) => row.id), ['newer', 'older']);
  assert.equal(favorites[0].project_name, 'Favorites Project');
  assert.equal(sessions.getSession('newer')?.favorited_at, '2026-12-02T00:00:00.000Z');

  const before = sessions.getSession('older')?.updated_at;
  sessions.updateSession('older', { favorited_at: null }, { skipTimestamp: true });
  assert.equal(sessions.getSession('older')?.favorited_at, null);
  assert.equal(sessions.getSession('older')?.updated_at, before, 'unstarring is not Session activity');
  assert.deepEqual(sessions.listFavoriteSessions().map((row) => row.id), ['newer']);
});
