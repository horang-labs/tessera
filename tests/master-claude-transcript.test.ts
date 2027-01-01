import assert from 'node:assert/strict';
import test from 'node:test';
import { buildClaudeStepRequest } from '../src/lib/master/claude-transcript';
import type { PiMessage } from '../src/lib/master/pi';

const options = { sessionId: 's', cwd: '/w', toolNames: new Set(['list']) };
const user = (content: string): PiMessage => ({ role: 'user', content, timestamp: 1 });
const assistant = (content: unknown[], stopReason = 'stop') => ({
  role: 'assistant', content, stopReason, timestamp: 1, model: 'm',
}) as unknown as PiMessage;
const result = (toolCallId: string): PiMessage => ({
  role: 'toolResult', toolCallId, toolName: 'list', content: [{ type: 'text', text: 'r' }], isError: false, timestamp: 1,
});
const callList = { type: 'toolCall', id: 'c1', name: 'list', arguments: {} };
const contents = (records: Array<Record<string, unknown>>) => records.map((record) => (
  (record.message as { role: string; content: Array<Record<string, unknown>> })
));

test('the newest user message goes to stdin and everything before it is history', () => {
  const { history, input } = buildClaudeStepRequest([
    user('a'), assistant([callList], 'toolUse'), result('c1'), assistant([{ type: 'text', text: 'b' }]), user('c'),
  ], options);
  const roles = contents(history).map((message) => message.role);
  assert.deepEqual(roles, ['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
  assert.equal(contents(history)[1]?.content[0]?.name, 'mcp__tessera__list');
  assert.equal(contents([input])[0]?.content[0]?.text, 'c');
});

test('a cut-off tool call is answered and a failed reply is left out', () => {
  const { history } = buildClaudeStepRequest([
    user('a'), assistant([callList], 'toolUse'), assistant([{ type: 'text', text: 'half' }], 'aborted'), user('next'),
  ], options);
  const text = JSON.stringify(history);
  assert.match(text, /"tool_use_id":"c1","is_error":true/);
  assert.doesNotMatch(text, /half/);
});
