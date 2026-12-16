import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readSummaryExcerpt } from '../src/lib/session/summary-excerpt';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-summary-'));
process.env.TESSERA_DATA_DIR = dir;
process.env.TESSERA_PRODUCTION_DB = '1';
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('legacy excerpt keeps the first request and recent result around oversized tool output', async () => {
  const file = path.join(dir, 'legacy.jsonl');
  const lines = [
    { type: 'user_message', content: 'Find this issue again' },
    { type: 'tool_call', output: 'x'.repeat(800_000) },
    { type: 'assistant_message', content: 'Latest verified result' },
  ];
  fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  const excerpt = await readSummaryExcerpt(file, 0, fs.statSync(file).size);
  assert.equal(excerpt.sampled, true);
  assert.deepEqual(excerpt.messages, ['user_message: Find this issue again', 'assistant_message: Latest verified result']);
});

test('manual regenerations update a durable card incrementally and preserve a concurrent manual rename', async () => {
  const { initDatabase } = await import('../src/lib/db/database');
  await initDatabase();
  const projects = await import('../src/lib/db/projects');
  const sessions = await import('../src/lib/db/sessions');
  const { sessionHistory } = await import('../src/lib/session-history');
  const { refreshSessionSummary, summaryRow } = await import('../src/lib/session/session-summary');
  const { cliProviderRegistry } = await import('../src/lib/cli/providers/registry');
  const { CodexAdapter } = await import('../src/lib/cli/providers/codex/adapter');
  projects.registerProject('p', dir, 'test', 'codex');
  const id = 'summary-test';
  sessions.createSession(id, 'p', 'Session 1', 'codex');
  const provider = new CodexAdapter();
  const inputs: string[] = [];
  provider.generateText = async prompt => {
    inputs.push(prompt);
    if (inputs.length === 2) sessions.updateSession(id, { title: 'Pinned', has_custom_title: 1 });
    return { text: JSON.stringify({ title: 'Result', purpose: 'Goal', progress: 'Done', stage: 'Review', remaining: '' }) };
  };
  cliProviderRegistry.register('codex', provider);
  const turn = (text: string) => {
    sessionHistory.recordUserMessage(id, text);
  };
  turn('First request');
  await refreshSessionSummary(id, 'u');
  assert.equal(sessions.getSession(id)?.title, 'Result');
  turn('Second request');
  turn('Third request');
  turn('Fourth request');
  await refreshSessionSummary(id, 'u');
  assert.match(inputs[1], /Fourth request/);
  assert.doesNotMatch(inputs[1], /First request/);
  assert.equal(sessions.getSession(id)?.title, 'Pinned');
});

test('CLI progress patches merge with the saved hover card and keep a pinned title', async () => {
  const { initDatabase } = await import('../src/lib/db/database');
  const { registerProject } = await import('../src/lib/db/projects');
  const { createSession, updateSession, getSession } = await import('../src/lib/db/sessions');
  const { accessSessionProgress } = await import('../src/lib/control/session-progress');
  await initDatabase();
  registerProject('cli-project', dir, 'CLI progress', 'claude-code');
  const id = 'cli-progress';
  createSession(id, 'cli-project', 'Original', 'claude-code');
  assert.equal(accessSessionProgress(id, 'u').card, null);
  accessSessionProgress(id, 'u', { title: 'Search fix', purpose: 'Repair search', remaining: 'Test' });
  assert.equal(getSession(id)?.title, 'Search fix');
  updateSession(id, { title: 'Pinned', has_custom_title: 1 });
  const renamed = accessSessionProgress(id, 'u');
  assert.equal(renamed.card?.title, 'Pinned');
  accessSessionProgress(id, 'u', { title: 'Agent title', progress: 'Tests passed', remaining: '' });
  const result = accessSessionProgress(id, 'u');
  assert.equal(result.titlePinned, true);
  assert.equal(result.card?.title, 'Pinned');
  assert.equal(result.card?.purpose, 'Repair search');
  assert.equal(result.card?.progress, 'Tests passed');
  assert.equal(result.card?.remaining, '');
  assert.equal(getSession(id)?.title, 'Pinned');
});
