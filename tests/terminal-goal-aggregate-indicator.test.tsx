import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useAnyTerminalGoalIndicator } from '@/hooks/use-terminal-goal-indicator';
import { useNotificationStore } from '@/stores/notification-store';
import { useTerminalGoalStore } from '@/stores/terminal-goal-store';
import type { TerminalGoalHistoryEntry } from '@/types/terminal-goal';

const achieved: TerminalGoalHistoryEntry = {
  provider: 'codex', objective: 'ship it', ending: 'complete', setAt: 1_000, endedAt: 5_000,
};

// Server rendering reads a store's initial state object, so seed that one.
function seed<T extends object>(store: { getInitialState: () => T }, patch: Partial<T>) {
  Object.assign(store.getInitialState(), patch);
}

function Probe({ ids, exclude }: { ids: string[]; exclude?: string }) {
  return <>{String(useAnyTerminalGoalIndicator(ids, exclude))}</>;
}

function setup(unreadSessionIds: string[]) {
  seed(useTerminalGoalStore, {
    bySessionId: {}, dismissedSetAt: {}, historyBySessionId: {}, endedBySessionId: { done: achieved },
  });
  seed(useNotificationStore, {
    notifications: unreadSessionIds.map((sessionId, index) => ({
      id: `n${index}`, sessionId, read: false,
    })) as never,
  });
}

test('a worktree row is purple only when the goal session itself is unread', () => {
  // The finished goal was read; another session finished a plain turn.
  setup(['other']);
  assert.equal(renderToStaticMarkup(<Probe ids={['done', 'other']} />), 'null');

  setup(['done']);
  assert.equal(renderToStaticMarkup(<Probe ids={['done', 'other']} />), 'achieved');

  // Unread, but it is the session on screen.
  assert.equal(renderToStaticMarkup(<Probe ids={['done', 'other']} exclude="done" />), 'null');
});
