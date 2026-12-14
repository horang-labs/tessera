import assert from 'node:assert/strict';
import test from 'node:test';
import { Terminal } from '@xterm/headless';
import {
  getTerminalSurface,
  type TerminalSurface,
} from '@/lib/terminal/terminal-surface-registry';
import { getTerminalTheme } from '@/lib/terminal/terminal-theme';
import { wsClient } from '@/lib/ws/client';

function createSurface(registryKey: string): TerminalSurface {
  return getTerminalSurface({
    registryKey,
    terminalId: 'shared-user-input-test-terminal',
    theme: getTerminalTheme(true),
    appearanceMode: 'dark',
    fontSize: 14,
  });
}

test('user input notifies only the exact surface that owns the input bar', () => {
  const originalSendTerminalInput = wsClient.sendTerminalInput;
  const first = createSurface('user-input-owner:first');
  const second = createSurface('user-input-owner:second');
  const sentSurfaceIds: string[] = [];
  let firstNotifications = 0;
  let secondNotifications = 0;

  first.setInputListener(() => {
    firstNotifications += 1;
  });
  second.setInputListener(() => {
    secondNotifications += 1;
  });
  wsClient.sendTerminalInput = (_terminalId, surfaceId) => {
    sentSurfaceIds.push(surfaceId);
    return true;
  };
  Reflect.set(first, 'attachedConnectionGeneration', 1);

  try {
    assert.equal(first.sendUserInput('from the first bar'), true);
    assert.deepEqual(sentSurfaceIds, [first.surfaceId]);
    assert.equal(firstNotifications, 1);
    assert.equal(secondNotifications, 0);
  } finally {
    wsClient.sendTerminalInput = originalSendTerminalInput;
    first.dispose({ detach: false });
    second.dispose({ detach: false });
  }
});

test('user paste uses the exact surface paste path and notifies only after delivery', () => {
  const first = createSurface('user-paste-owner:first');
  const second = createSurface('user-paste-owner:second');
  const pasted: string[] = [];
  let firstNotifications = 0;
  let secondNotifications = 0;

  first.setInputListener(() => {
    firstNotifications += 1;
  });
  second.setInputListener(() => {
    secondNotifications += 1;
  });
  Reflect.set(first, 'terminal', {
    paste: (data: string) => pasted.push(data),
  });

  try {
    const imagePath = '/tmp/tessera-uploads/phone image.png';
    assert.equal(first.pasteUserInput(imagePath), true);
    assert.deepEqual(pasted, [imagePath]);
    assert.equal(pasted[0].includes('\r'), false, 'image paste must not append Enter');
    assert.equal(firstNotifications, 1);
    assert.equal(secondNotifications, 0);

    Reflect.set(first, 'terminal', null);
    assert.equal(first.pasteUserInput('/tmp/unavailable.png'), false);
    assert.equal(firstNotifications, 1, 'a rejected paste must not pin the preview');
  } finally {
    Reflect.set(first, 'terminal', null);
    first.dispose({ detach: false });
    second.dispose({ detach: false });
  }
});

test('phone jump follows the visible Claude hint on its own surface', async () => {
  const surface = getTerminalSurface({
    registryKey: 'phone-jump-peek',
    terminalId: 'phone-jump',
    theme: getTerminalTheme(true),
    appearanceMode: 'dark',
    fontSize: 14,
    launch: { providerId: 'claude-code', sessionId: 'session' },
  });
  const terminal = new Terminal({ cols: 60, rows: 8, allowProposedApi: true });
  const write = (data: string) => new Promise<void>((done) => terminal.write(data, done));
  const hint = 'Jump to bottom (ctrl+End) ↓';
  const original = wsClient.sendTerminalInput;
  const sent: string[] = [];
  try {
    Reflect.set(surface, 'attachedConnectionGeneration', 1);
    Reflect.set(surface, 'state', { ...surface.getSnapshot(), status: 'running' });
    Reflect.set(surface, 'terminal', terminal);
    await write('quoted ' + hint);
    surface.setKeyboardOwner('input-bar');
    assert.equal(surface.getSnapshot().isAtBottom, true);
    await write('\x1b[2K\r ▸ 6 \x1b[7m' + hint + '\x1b[0m');
    surface.setKeyboardOwner('xterm');
    surface.setKeyboardOwner('input-bar');
    assert.equal(surface.getSnapshot().isAtBottom, false);
    wsClient.sendTerminalInput = (_, id, data) => {
      assert.equal(id, surface.surfaceId);
      sent.push(data);
      return true;
    };
    surface.scrollToBottom();
    await write('\x1b[2K\rCurrent prompt');
    surface.scrollToBottom();
    assert.deepEqual(sent, ['\x1b[1;5F']);
  } finally {
    wsClient.sendTerminalInput = original;
    terminal.dispose();
    Reflect.set(surface, 'terminal', null);
    surface.dispose({ detach: false });
  }
});
