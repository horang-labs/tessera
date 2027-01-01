import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tessera-control-caller-'));
process.env.TESSERA_DATA_DIR = path.join(testRoot, 'data');
process.env.TESSERA_PRODUCTION_DB = '1';
test.after(() => fs.rmSync(testRoot, { recursive: true, force: true }));

test('a background conversation is attributed to the Session showing it, not the one that started the daemon', async () => {
  const { initDatabase } = await import('@/lib/db/database');
  const { registerProject } = await import('@/lib/db/projects');
  const { createSession } = await import('@/lib/db/sessions');
  const { bindTerminalProviderSession } = await import('@/lib/db/terminal-provider-sessions');
  const { resolveConversationCaller } = await import('@/lib/control/caller-session');
  await initDatabase();
  const projectId = path.join(testRoot, 'project');
  registerProject(projectId, projectId, 'Project');
  createSession('daemon-origin', projectId, 'Origin', 'claude-code');
  createSession('fork', projectId, 'Fork', 'claude-code');
  createSession('codex', projectId, 'Codex', 'codex');
  bindTerminalProviderSession({
    providerId: 'claude-code', providerSessionId: 'conversation', tesseraSessionId: 'fork',
  });

  const injected = {
    agentEnvironment: 'wsl' as const, projectId: 'other', sessionId: 'daemon-origin', worktreeId: 'wt_origin',
  };
  // The origin's Worktree must not survive either.
  assert.deepEqual(resolveConversationCaller(injected, 'conversation'), {
    agentEnvironment: 'wsl', projectId, sessionId: 'fork',
  });
  assert.equal(resolveConversationCaller(injected, 'fork').sessionId, 'fork');
  assert.equal(resolveConversationCaller(injected, 'unknown'), injected);
  // A command run outside Tessera stays outside.
  const outside = { agentEnvironment: 'wsl' as const };
  assert.equal(resolveConversationCaller(outside, 'conversation'), outside);
  const codex = { ...injected, sessionId: 'codex' };
  assert.equal(resolveConversationCaller(codex, 'conversation'), codex);
});
