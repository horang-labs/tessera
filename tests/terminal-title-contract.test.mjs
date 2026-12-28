import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const claudeAdapterSource = fs.readFileSync(
  new URL('../src/lib/cli/providers/claude-code/adapter.ts', import.meta.url),
  'utf8',
);
const hookReceiverSource = fs.readFileSync(
  new URL('../src/lib/cli/hook-receiver.ts', import.meta.url),
  'utf8',
);

test('Claude title generation uses a title-only system prompt', () => {
  assert.match(claudeAdapterSource, /const TITLE_SYSTEM_PROMPT/);
  assert.match(claudeAdapterSource, /'--system-prompt',\s*TITLE_SYSTEM_PROMPT/);
  assert.match(claudeAdapterSource, /Return only one valid JSON object/);
});

test('terminal prompts apply the immediate local title before the Stop event', () => {
  assert.match(
    hookReceiverSource,
    /event === 'UserPromptSubmit'[\s\S]*applyImmediateSessionTitle\(sessionId, prompt\)/,
  );
  assert.match(hookReceiverSource, /type: 'session_title_updated'[\s\S]*silent: true/);
});
