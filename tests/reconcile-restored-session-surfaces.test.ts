import assert from 'node:assert/strict';
import test from 'node:test';

import { reconcileRestoredSessionSurfaces } from '@/lib/session/reconcile-restored-session-surfaces';
import { projectViewWorkspaceState } from '@/lib/projects/project-view-workspace-state-client';
import { usePanelStore } from '@/stores/panel-store';
import { useSessionStore } from '@/stores/session-store';
import { useTabStore } from '@/stores/tab-store';

function openTabs(...sessionIds: string[]): void {
  useSessionStore.setState(useSessionStore.getInitialState(), true);
  usePanelStore.setState({ tabPanels: {}, activeTabId: '' });
  useTabStore.setState({ ...useTabStore.getInitialState(), tabs: [], lruTabIds: [], activeTabId: '' }, true);
  for (const sessionId of sessionIds) useTabStore.getState().createTab(sessionId);
}

function openSessionIds(): (string | null)[] {
  const { tabPanels } = usePanelStore.getState();
  return useTabStore.getState().tabs.flatMap((tab) => (
    Object.values(tabPanels[tab.id]!.panels).map((panel) => panel.sessionId)
  ));
}

function respond(answers: Record<string, () => Response>): void {
  globalThis.fetch = (async (url: string) => (
    answers[url.split('/').at(-1)!]!()
  )) as typeof fetch;
}

const gone = () => Response.json({ code: 'SESSION_NOT_FOUND' }, { status: 404 });
const found = (id: string, archived: boolean) => () => Response.json({
  session: { id, title: id, projectDir: 'p', originProjectId: 'p', archived, isRunning: false },
});

test('closes tabs of deleted and archived Sessions and names the ones that still exist', async () => {
  openTabs('deleted', 'archived', 'alive');
  respond({ deleted: gone, archived: found('archived', true), alive: found('alive', false) });

  await reconcileRestoredSessionSurfaces();

  assert.deepEqual(openSessionIds(), ['alive']);
  assert.equal(projectViewWorkspaceState.resolveSession('alive')?.title, 'alive');
});

test('closing the only dead tab leaves one empty tab', async () => {
  openTabs('deleted');
  respond({ deleted: gone });
  await reconcileRestoredSessionSurfaces();
  assert.deepEqual(openSessionIds(), [null]);
});

test('keeps tabs when the server gives no definite answer', async () => {
  openTabs('offline', 'failing', 'unauthorized', 'foreign-404');
  respond({
    offline: () => { throw new TypeError('Failed to fetch'); },
    failing: () => new Response('boom', { status: 500 }),
    unauthorized: () => Response.json({}, { status: 401 }),
    'foreign-404': () => new Response('<html>', { status: 404 }),
  });
  await reconcileRestoredSessionSurfaces();
  assert.deepEqual(openSessionIds(), ['offline', 'failing', 'unauthorized', 'foreign-404']);
});
