import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applySessionReplayEvent,
  createEmptySessionReplayState,
  reduceSessionReplayEvents,
} from '../src/lib/session-replay-reducer';
import type { SessionReplayEvent } from '../src/lib/session-replay-types';

const timestamp = '2026-01-01T00:00:00.000Z';

function conversation(turns: number): SessionReplayEvent[] {
  return Array.from({ length: turns }, (_, i) => [
    { type: 'user_message', content: `q${i}`, timestamp },
    { type: 'thinking_start', thinkingId: `t${i % 7}`, content: 'a', timestamp },
    { type: 'thinking_delta', thinkingId: `t${i % 7}`, contentDelta: 'b', status: 'completed', timestamp },
    { type: 'tool_call', toolUseId: `u${i}`, toolName: 'Bash', toolParams: { i }, status: 'running', timestamp },
    { type: 'workflow_event', kind: 'started', taskId: `w${i % 5}`, timestamp },
    { type: 'tool_call', toolUseId: `u${i}`, toolName: '', toolParams: {}, status: 'completed', output: 'ok', timestamp },
    { type: 'tool_call', toolName: 'Read', toolParams: {}, status: 'completed', timestamp },
    { type: 'assistant_message', content: `a${i}`, timestamp },
  ] as unknown as SessionReplayEvent[]).flat();
}

test('batch replay matches applying the same events one at a time', () => {
  const events = conversation(40);
  const stepped = events.reduce(
    (state, event) => applySessionReplayEvent('s', state, event),
    createEmptySessionReplayState(),
  );
  assert.deepEqual(reduceSessionReplayEvents('s', events), stepped);
});

test('applying one live event leaves the previous state untouched', () => {
  const [first, second] = conversation(1);
  const before = applySessionReplayEvent('s', createEmptySessionReplayState(), first);
  applySessionReplayEvent('s', before, second);
  assert.equal(before.messages.length, 1);
});
