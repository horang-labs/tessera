import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createClaudeBackgroundActivityObserver,
  parseClaudeJobActivity,
} from '@/lib/cli/providers/claude-code/background-job-activity';
import { resolveBackgroundActivityStatus } from '@/lib/terminal/background-session-activity';

const ID = 'f5979eac-f5ca-4bdb-bdb0-fa17cf14b25e';
const job = (tempo: string, extra: Record<string, unknown> = {}) => JSON.stringify({
  // The daemon keeps `working` after a turn ends; only tempo tells them apart.
  state: 'working', tempo, sessionId: ID, resumeSessionId: ID, backend: 'daemon', ...extra,
});

test('job tempo decides activity and another conversation is never read as this one', () => {
  assert.deepEqual(parseClaudeJobActivity(job('active'), ID), { active: true });
  assert.deepEqual(parseClaudeJobActivity(job('idle'), ID), { active: false });
  assert.deepEqual(
    parseClaudeJobActivity(job('blocked', { needs: 'approve the merge' }), ID),
    { active: false, preview: 'approve the merge' },
  );
  assert.equal(parseClaudeJobActivity(job('active'), 'f5979eac-other'), null);
  assert.equal(parseClaudeJobActivity('{"tempo":"act', ID), null);
});

test('only a turn seen running completes', () => {
  assert.equal(resolveBackgroundActivityStatus(undefined, { active: true }), 'running');
  assert.equal(resolveBackgroundActivityStatus('idle', { active: true }), 'running');
  assert.equal(resolveBackgroundActivityStatus('running', { active: true }), null);
  assert.equal(resolveBackgroundActivityStatus('running', { active: false }), 'completed');
  assert.equal(resolveBackgroundActivityStatus(undefined, { active: false }), 'idle');
  assert.equal(resolveBackgroundActivityStatus('completed', { active: false }), null);
});

test('the observer follows an atomically replaced job file until disposed', async (t) => {
  const jobsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tessera-job-activity-'));
  t.after(() => fs.rmSync(jobsDir, { recursive: true, force: true }));
  const file = path.join(jobsDir, ID.slice(0, 8), 'state.json');
  fs.mkdirSync(path.dirname(file));
  const write = (content: string) => {
    fs.writeFileSync(`${file}.tmp`, content);
    fs.renameSync(`${file}.tmp`, file);
  };
  const seen: boolean[] = [];
  const observer = createClaudeBackgroundActivityObserver({
    providerSessionId: ID,
    jobsDir,
    environment: 'native',
    pollIntervalMs: 5,
    onActivity: ({ active }) => { if (seen.at(-1) !== active) seen.push(active); },
  });
  t.after(() => observer.dispose());
  const until = async (length: number) => {
    for (let i = 0; i < 400 && seen.length < length; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(seen.length, length);
  };
  write(job('active'));
  await until(1);
  write('{"half');
  await new Promise((resolve) => setTimeout(resolve, 30));
  write(job('idle'));
  await until(2);
  write(job('active'));
  await until(3);
  assert.deepEqual(seen, [true, false, true]);
  observer.dispose();
  write(job('idle'));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(seen.length, 3);
});
