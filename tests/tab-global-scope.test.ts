import assert from 'node:assert/strict';
import test from 'node:test';
import { usePanelStore } from '@/stores/panel-store';
import { useSessionStore } from '@/stores/session-store';
import { useTabStore } from '@/stores/tab-store';
import { ALL_PROJECTS_SENTINEL } from '@/lib/constants/project-strip';
import type { ProjectGroup, UnifiedSession } from '@/types/chat';

const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  },
});

function project(dir: string): ProjectGroup {
  const session: UnifiedSession = {
    id: `session-${dir}`, title: dir, projectDir: dir, originProjectId: dir,
    isRunning: false, status: 'completed', lastModified: '', createdAt: '', archived: false,
  };
  return {
    encodedDir: dir, displayName: dir, decodedPath: `/${dir}`, isCurrent: false,
    sessions: [session], totalSessions: 1, loadedCount: 1, allLoaded: true,
    nextCursor: null, loadBatchIndex: 0,
  };
}

/** A split tab holding Sessions of `aigc` and `bl`, made while viewing All Projects. */
function setUpMixedTab(): string {
  storage.clear();
  useSessionStore.setState({
    ...useSessionStore.getInitialState(),
    projects: [project('aigc'), project('bl'), project('tessera')],
  }, true);
  useTabStore.setState(useTabStore.getInitialState(), true);
  useTabStore.getState().switchProject(ALL_PROJECTS_SENTINEL);
  return useTabStore.getState().createTabWithSessions(['session-aigc', 'session-bl'])!;
}

const isVisible = (tabId: string) => useTabStore.getState().tabs.some((tab) => tab.id === tabId);
const go = (dir: string) => useTabStore.getState().switchProject(dir);

test('a tab mixing Projects shows only in those Projects and survives being hidden', () => {
  const mixed = setUpMixedTab();
  go('tessera');
  assert.equal(isVisible(mixed), false);
  assert.equal(usePanelStore.getState().tabPanels[mixed], undefined);
  useTabStore.getState().createTabWithSession('session-tessera');
  for (const dir of ['aigc', 'tessera', 'bl', 'tessera', ALL_PROJECTS_SENTINEL]) {
    go(dir);
    assert.equal(isVisible(mixed), dir !== 'tessera', dir);
  }
  assert.equal(Object.keys(usePanelStore.getState().tabPanels[mixed]!.panels).length, 2);
});

test('a hidden tab survives a restart that has not loaded Sessions yet', () => {
  const mixed = setUpMixedTab();
  go('tessera');
  useTabStore.getState().persistToLocalStorage();
  useSessionStore.setState(useSessionStore.getInitialState(), true);
  useTabStore.setState(useTabStore.getInitialState(), true);
  useTabStore.getState().restoreFromLocalStorage();
  assert.equal(isVisible(mixed), false);
  go('bl');
  assert.equal(isVisible(mixed), true);
});

test('a closed mixed tab does not come back', () => {
  const mixed = setUpMixedTab();
  go('aigc');
  useTabStore.getState().closeTab(mixed);
  for (const dir of ['tessera', 'bl', ALL_PROJECTS_SENTINEL]) {
    go(dir);
    assert.equal(isVisible(mixed), false, dir);
  }
});

test('removing a Project keeps tabs hidden from it', () => {
  const mixed = setUpMixedTab();
  go('tessera');
  useTabStore.getState().removeProjectTabs('tessera');
  go('aigc');
  assert.equal(isVisible(mixed), true);
});
