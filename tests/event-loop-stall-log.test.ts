import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  appendStallRecord,
  describeRequest,
  noteServerActivity,
  startEventLoopStallLog,
} from '../src/lib/event-loop-stall-log';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tessera-stall-log-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a blocked event loop is recorded with what was running, and idle time is not', async () => {
  const file = path.join(dir, 'logs', 'stalls.jsonl');
  const stop = startEventLoopStallLog(file);
  try {
    await wait(500);
    assert.equal(fs.existsSync(file), false);
    const done = noteServerActivity('GET /api/slow');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
    await wait(300);
    done();
  } finally {
    stop();
  }
  const records = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(records.length, 1);
  assert.ok(records[0].blockedMs >= 500);
  assert.deepEqual(records[0].running, ['GET /api/slow']);
});

test('the log keeps one previous generation once it reaches its size cap', async () => {
  const file = path.join(dir, 'capped.jsonl');
  for (let n = 0; n < 5; n += 1) await appendStallRecord(file, { n }, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"n":4}\n');
  assert.equal(fs.readFileSync(`${file}.1`, 'utf8'), '{"n":3}\n');
});

test('request names drop identifiers and queries', () => {
  assert.equal(
    describeRequest('POST', '/api/sessions/52ad99b5-9376-4969-b0f0-146a2856e017/archive?x=secret'),
    'POST /api/sessions/:id/archive',
  );
  assert.equal(describeRequest('GET', '/api/sessions/projects/%2Fhome%2Fme'), 'GET /api/sessions/projects/:id');
});
