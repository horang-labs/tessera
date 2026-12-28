import assert from 'node:assert/strict';
import test from 'node:test';
import { handleIncomingServerMessage } from '@/lib/ws/client-message-handlers';
import type { ServerTransportMessage } from '@/lib/ws/message-types';
import { revertSessionTitleChange } from '@/lib/session/rename-session-request';
import { useNotificationStore } from '@/stores/notification-store';
import { useSessionStore } from '@/stores/session-store';

const originalFetch = globalThis.fetch;

function reset(): void {
  useNotificationStore.setState({ toasts: [] });
  useSessionStore.setState({ projects: [] });
}

function receive(msg: Record<string, unknown>): void {
  handleIncomingServerMessage({
    msg: { type: 'session_mutated', kind: 'updated', projectId: 'p', ...msg } as ServerTransportMessage,
    providersListCallbacks: new Map(),
    cliStatusCallbacks: new Map(),
    wasReconnect: false,
  });
}

const change = (previousTitle: string, title: string, previousPinned = false) => ({
  previousTitle, previousPinned, title, source: 'agent' as const,
});

test.beforeEach(() => {
  reset();
  globalThis.fetch = async () => Response.json({ projects: [], tasks: [] });
});
test.afterEach(() => { globalThis.fetch = originalFetch; reset(); });

test('an agent title change shows one toast with both titles', () => {
  receive({ sessionId: 's1', titleChange: change('Old', 'New') });

  const { toasts } = useNotificationStore.getState();
  assert.equal(toasts.length, 1);
  assert.deepEqual(
    { ...toasts[0].sessionTitleChange },
    { sessionId: 's1', label: undefined, previousTitle: 'Old', previousPinned: false, title: 'New' },
  );
});

test('a plain session mutation (for example a rename done in the UI) shows no toast', () => {
  receive({ sessionId: 's1' });
  receive({ sessionId: 's1', originClientId: 'other-window' });

  assert.deepEqual(useNotificationStore.getState().toasts, []);
});

test('consecutive changes of one session merge into one toast and keep the first previous title', () => {
  receive({ sessionId: 's1', titleChange: change('Old', 'Mid') });
  const first = useNotificationStore.getState().toasts[0];
  receive({ sessionId: 's1', titleChange: change('Mid', 'Final') });

  const { toasts } = useNotificationStore.getState();
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].id, first.id);
  assert.equal(toasts[0].sessionTitleChange?.previousTitle, 'Old');
  assert.equal(toasts[0].sessionTitleChange?.title, 'Final');
});

test('changing back to the first title removes the toast', () => {
  receive({ sessionId: 's1', titleChange: change('Old', 'Mid') });
  receive({ sessionId: 's1', titleChange: change('Mid', 'Old') });

  assert.deepEqual(useNotificationStore.getState().toasts, []);
});

test('different sessions each get their own toast', () => {
  receive({ sessionId: 's1', titleChange: change('A', 'B') });
  receive({ sessionId: 's2', titleChange: change('C', 'D') });

  const ids = useNotificationStore.getState().toasts.map((t) => t.sessionTitleChange?.sessionId);
  assert.deepEqual(ids, ['s1', 's2']);
});

test('undo renames the session back to the first previous title through the rename API', async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  globalThis.fetch = async (input, init) => {
    if (init?.body) calls.push({ url: String(input), body: JSON.parse(String(init.body)) });
    return Response.json({ projects: [], tasks: [] });
  };
  receive({ sessionId: 's1', titleChange: change('Old', 'Mid') });
  receive({ sessionId: 's1', titleChange: change('Mid', 'Final') });
  const merged = useNotificationStore.getState().toasts[0].sessionTitleChange!;

  await revertSessionTitleChange(merged, ((key: string) => key) as never);

  assert.deepEqual(calls, [{
    url: '/api/sessions/s1/rename',
    body: { title: 'Old', hasCustomTitle: false },
  }]);
});

test('undo sends the pin state from before the change, and leaves the UI-side pin flag alone', async () => {
  const calls: unknown[] = [];
  globalThis.fetch = async (_input, init) => {
    if (init?.body) calls.push(JSON.parse(String(init.body)));
    return Response.json({ projects: [], tasks: [] });
  };
  receive({ sessionId: 's1', titleChange: change('User title', 'Agent', true) });
  receive({ sessionId: 's1', titleChange: change('Agent', 'Agent 2') });
  const merged = useNotificationStore.getState().toasts[0].sessionTitleChange!;
  assert.equal(merged.previousPinned, true);

  await revertSessionTitleChange(merged, ((key: string) => key) as never);

  assert.deepEqual(calls, [{ title: 'User title', hasCustomTitle: true }]);
  // An undo is a plain mutation, not an agent change: it must not raise another toast.
  receive({ sessionId: 's1' });
  assert.equal(
    useNotificationStore.getState().toasts.filter((t) => t.sessionTitleChange).length,
    1,
  );
});
