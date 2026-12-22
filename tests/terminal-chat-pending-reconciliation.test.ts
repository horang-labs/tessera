import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type PendingTerminalChatSend,
  readPendingTerminalChatSends,
  reconcilePendingTerminalChatMessages,
  registerPendingTerminalChatMessage,
} from '@/lib/chat/terminal-chat-live-refresh';
import { useChatStore } from '@/stores/chat-store';
import type { EnhancedMessage } from '@/types/chat';

function userMessage(id: string, content: string, timestamp: string): EnhancedMessage {
  return { id, type: 'text', role: 'user', content, timestamp };
}

function pendingSend(
  message: EnhancedMessage,
  knownUserMessageIds: string[] = [],
): PendingTerminalChatSend {
  return { message, knownUserMessageIds: new Set(knownUserMessageIds) };
}

test('a new canonical prompt ending with the optimistic send confirms that pending message', () => {
  const pending = pendingSend(userMessage(
    'terminal-chat-pending-1',
    '힙스필드의 Angles 2.0 이건 왜 추천안해주냐',
    '2026-08-09T05:32:06.579Z',
  ));
  const canonical = userMessage(
    'hist-user-96',
    `Angles 2.0${pending.message.content}`,
    '2026-08-09T05:32:07.498Z',
  );

  assert.deepEqual(reconcilePendingTerminalChatMessages([pending], [canonical]), []);
});

test('an exact new canonical prompt still confirms the optimistic send', () => {
  const pending = pendingSend(
    userMessage('terminal-chat-pending-exact', 'exact text', '2026-08-09T05:32:06.000Z'),
  );
  const canonical = userMessage('hist-user-exact', 'exact text', '2026-08-09T05:32:07.000Z');

  assert.deepEqual(reconcilePendingTerminalChatMessages([pending], [canonical]), []);
});

test('a sender clock ahead of the agent clock still confirms the send', () => {
  // Phone over Tailscale: the browser stamped the send after the agent stamped
  // the transcript turn. A clock comparison left both bubbles on screen.
  const pending = pendingSend(userMessage(
    'terminal-chat-pending-skew',
    '바이블은 어차피 앞에 이미 다 들어가있는가 아닌가',
    '2026-12-19T08:19:55.900Z',
  ), ['hist-user-older']);
  const canonical = userMessage(
    '3f6798bc-7cc3-40f6-9292-aad5365a3ac4',
    '바이블은 어차피 앞에 이미 다 들어가있는가 아닌가',
    '2026-12-19T08:19:54.410Z',
  );

  assert.deepEqual(reconcilePendingTerminalChatMessages([pending], [canonical]), []);
});

test('a turn already on screen at send time cannot confirm a new pending send', () => {
  const pending = pendingSend(
    userMessage('terminal-chat-pending-2', 'repeat me', '2026-08-09T05:32:06.579Z'),
    ['hist-user-1'],
  );
  const oldCanonical = userMessage('hist-user-1', 'draft repeat me', '2026-08-09T05:31:00.000Z');

  assert.deepEqual(
    reconcilePendingTerminalChatMessages([pending], [oldCanonical]),
    [pending],
  );
});

test('one canonical user turn confirms at most one pending send', () => {
  const first = pendingSend(userMessage('terminal-chat-pending-3', 'same', '2026-08-09T05:32:06.000Z'));
  const second = pendingSend(userMessage('terminal-chat-pending-4', 'same', '2026-08-09T05:32:06.100Z'));
  const canonical = userMessage('hist-user-2', 'draft same', '2026-08-09T05:32:07.000Z');

  assert.deepEqual(
    reconcilePendingTerminalChatMessages([first, second], [canonical]),
    [second],
  );
});

test('registration remembers the canonical turns on screen and keeps the submission timestamp', () => {
  const sessionId = 'terminal-chat-registration-baseline';
  const content = '기존 플랫폼 값이 있으면 추가하지 않아도 됩니다';
  const submittedAt = '2026-08-15T02:52:05.878Z';
  const store = useChatStore.getState();

  try {
    store.addMessage(sessionId, userMessage('hist-user-earlier', content, '2026-08-15T02:50:00.000Z'));
    registerPendingTerminalChatMessage(sessionId, content, submittedAt);

    const [send] = readPendingTerminalChatSends(sessionId);
    assert.ok(send);
    assert.equal(send.message.timestamp, submittedAt);
    assert.deepEqual([...send.knownUserMessageIds], ['hist-user-earlier']);

    const earlier = userMessage('hist-user-earlier', content, '2026-08-15T02:50:00.000Z');
    const canonical = userMessage('hist-user-captured', content, '2026-08-15T02:52:05.000Z');
    assert.deepEqual(reconcilePendingTerminalChatMessages([send], [earlier]), [send]);
    assert.deepEqual(reconcilePendingTerminalChatMessages([send], [earlier, canonical]), []);
  } finally {
    useChatStore.getState().clearSession(sessionId);
  }
});
