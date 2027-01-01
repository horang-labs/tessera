import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { handleWorkspaceFileRequest, type WorkspaceFileRequest } from '@/lib/workspace-tabs/workspace-file-request-handler';
import { parseWorkspaceFileSessionId } from '@/lib/workspace-tabs/special-session';
import { clearWorkspaceFileDirty, markWorkspaceFileDirty } from '@/lib/workspace-files/workspace-dirty-registry';
import { requestWorkspaceFile, resolveWorkspaceFileResponse } from '@/lib/ws/workspace-file-requests';
import type { ServerTransportMessage } from '@/lib/ws/message-types';
import { useBoardStore } from '@/stores/board-store';
import { usePanelStore } from '@/stores/panel-store';
import { useSettingsStore } from '@/stores/settings-store';
import { useTabStore } from '@/stores/tab-store';

let rect = { width: 1200, height: 800 };
let phone = false;
Object.assign(globalThis, {
  document: { querySelector: () => ({ getBoundingClientRect: () => rect }) },
});

function send(action: 'open' | 'close', path: string, side = false, sessionId = 's1') {
  const request: WorkspaceFileRequest = {
    type: 'workspace_file_request', openId: 'x', sessionId, path, action, side, reveal: false,
  };
  return handleWorkspaceFileRequest(request);
}

/** Files shown per tab, and whether the Session panel has the focus. */
function layout() {
  const { tabPanels, activeTabId } = usePanelStore.getState();
  const active = tabPanels[activeTabId];
  return {
    tabs: useTabStore.getState().tabs.map((tab) => (
      Object.values(tabPanels[tab.id].panels).map((panel) => (
        panel.sessionId ? parseWorkspaceFileSessionId(panel.sessionId)?.path ?? panel.sessionId : null
      ))
    )),
    focused: active.panels[active.activePanelId].sessionId,
    root: active.layout.type,
  };
}

beforeEach(() => {
  rect = { width: 1200, height: 800 };
  phone = false;
  Object.assign(globalThis, { window: { matchMedia: () => ({ matches: phone }) } });
  useTabStore.setState({
    tabs: [{ id: 't1', isPreview: false } as never],
    activeTabId: 't1', lruTabIds: ['t1'], projectTabStates: {}, globalTabState: null,
    tabOrderIdsByScope: {}, currentProjectDir: null,
  });
  usePanelStore.setState({
    activeTabId: 't1',
    tabPanels: {
      t1: { layout: { type: 'leaf', panelId: 'p1' }, panels: { p1: { id: 'p1', sessionId: 's1' } }, activePanelId: 'p1' },
    },
  });
  useBoardStore.setState({ viewMode: 'list', peekSessionId: null, peekFileRef: null, peekFileDirty: false });
});

test('a side file splits the Session tab, keeps typing in the Session, and closes back to one panel', () => {
  assert.equal(send('open', 'A.md', true), 'side');
  assert.deepEqual(layout(), { tabs: [['s1', 'A.md']], focused: 's1', root: 'hsplit' });
  assert.equal(send('open', 'A.md', true), 'side');
  assert.equal(send('open', '/mnt/e/B.md', true), 'side');
  assert.deepEqual(layout().tabs, [['s1', 'A.md', '/mnt/e/B.md']]);

  assert.equal(send('close', 'A.md'), 'closed');
  assert.equal(send('close', '/mnt/e/B.md'), 'closed');
  assert.deepEqual(layout(), { tabs: [['s1']], focused: 's1', root: 'leaf' });
  assert.equal(send('close', 'A.md'), 'not_open');
});

test('a plain open uses a tab, and asking for the side moves that tab over', () => {
  assert.equal(send('open', 'A.md'), 'tab');
  assert.deepEqual(layout().tabs, [['s1'], ['A.md']]);
  assert.equal(send('open', 'A.md'), 'tab');
  assert.equal(layout().tabs.length, 2);
  assert.equal(send('open', 'A.md', true), 'side');
  assert.deepEqual(layout().tabs, [['s1', 'A.md']]);
});

test('a file beside another Session never pulls the caller into that tab, nor is it moved or closed', () => {
  useTabStore.setState((state) => ({ tabs: [{ id: 't0', isPreview: false } as never, ...state.tabs] }));
  usePanelStore.setState((state) => ({ tabPanels: {
    t0: { layout: { type: 'leaf', panelId: 'p0' }, panels: { p0: { id: 'p0', sessionId: 's0' } }, activePanelId: 'p0' },
    ...state.tabPanels,
  } }));
  assert.equal(send('open', '/mnt/e/A.md', true, 's0'), 'side');
  assert.equal(send('close', '/mnt/e/A.md'), 'not_open');

  assert.equal(send('open', '/mnt/e/A.md'), 'tab');
  assert.deepEqual(layout(), {
    tabs: [['s0', '/mnt/e/A.md'], ['s1'], ['/mnt/e/A.md']], focused: layout().focused, root: 'leaf',
  });
  assert.equal(useTabStore.getState().activeTabId, useTabStore.getState().tabs[2].id);

  assert.equal(send('open', '/mnt/e/A.md', true), 'side');
  assert.deepEqual(layout().tabs, [['s0', '/mnt/e/A.md'], ['s1', '/mnt/e/A.md']]);
  assert.equal(useTabStore.getState().activeTabId, 't1');
});

test('unsaved edits are never closed or moved', () => {
  send('open', 'A.md');
  markWorkspaceFileDirty('session:s1', 'A.md');
  assert.equal(send('close', 'A.md'), 'unsaved');
  assert.equal(send('open', 'A.md', true), 'tab');
  assert.deepEqual(layout().tabs, [['s1'], ['A.md']]);
  clearWorkspaceFileDirty('session:s1', 'A.md');
  assert.equal(send('close', 'A.md'), 'closed');
});

test('a phone or a narrow panel gets a tab, and a window without the Session declines', () => {
  rect = { width: 400, height: 800 };
  assert.equal(send('open', 'A.md', true), 'tab');
  assert.equal(send('close', 'A.md'), 'closed');
  rect = { width: 1200, height: 800 };
  phone = true;
  assert.equal(send('open', 'A.md', true), 'tab');
  assert.equal(send('open', 'B.md', true, 'elsewhere'), 'declined');
});

test('Kanban Session Peek shows the file in its own sidecar', () => {
  useSettingsStore.setState((state) => ({
    sidebarCollapsed: false, settings: { ...state.settings, kanbanSessionOpenMode: 'peek' },
  }));
  useBoardStore.setState({ viewMode: 'board', peekSessionId: 's1' });
  assert.equal(send('open', 'A.md', true), 'side');
  assert.equal(useBoardStore.getState().peekFileRef?.type, 'workspace-file');
  assert.deepEqual(layout().tabs, [['s1']]);
  useBoardStore.setState({ peekFileDirty: true });
  assert.equal(send('close', 'A.md'), 'unsaved');
  useBoardStore.setState({ peekFileDirty: false });
  assert.equal(send('close', 'A.md'), 'closed');
  assert.equal(useBoardStore.getState().peekFileRef, null);
});

test('the server reports the window that acted, not the ones that declined', async () => {
  const ask = (answers: Array<'side' | 'declined' | 'unsaved' | 'closed'>) => requestWorkspaceFile({
    userId: 'u', sessionId: 's1', path: 'A.md', action: 'open', side: true, reveal: false, timeoutMs: 50,
    sendToUser: (_user, message: ServerTransportMessage) => {
      if (message.type !== 'workspace_file_request') return 0;
      queueMicrotask(() => {
        resolveWorkspaceFileResponse('someone-else', message.openId, 'side');
        answers.forEach((answer) => resolveWorkspaceFileResponse('u', message.openId, answer));
      });
      return 2;
    },
  });
  assert.equal((await ask(['declined', 'side'])).outcome, 'side');
  assert.equal((await ask(['closed', 'unsaved'])).outcome, 'unsaved');
  assert.equal((await ask(['declined', 'declined'])).outcome, 'declined');
  assert.equal((await ask([])).outcome, 'declined');
});
