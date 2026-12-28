'use client';

import { getPeekSessionTabState, getSessionTabState } from '@/lib/workspace-tabs/session-tab-state';
import { useBoardStore } from '@/stores/board-store';
import { useSettingsStore } from '@/stores/settings-store';
import { useTabStore } from '@/stores/tab-store';
import { usePanelStore } from '@/stores/panel-store';

export function useSessionTabState(sessionIds: string | readonly string[]) {
  const tabs = useTabStore((state) => state.tabs);
  const activeTabId = useTabStore((state) => state.activeTabId);
  const ids = typeof sessionIds === 'string' ? [sessionIds] : sessionIds;
  // Select a primitive so unrelated panel activity does not rerender every row.
  return usePanelStore((state) => getSessionTabState(ids, tabs, activeTabId, state.tabPanels));
}

/** Board cards follow the Peek dialog instead of the tab workspace hidden behind it. */
export function useKanbanSessionTabState(sessionIds: string | readonly string[]) {
  const ids = typeof sessionIds === 'string' ? [sessionIds] : sessionIds;
  const tabState = useSessionTabState(ids);
  const isPeekMode = useSettingsStore((state) => state.settings.kanbanSessionOpenMode === 'peek');
  return useBoardStore((state) => (
    isPeekMode ? getPeekSessionTabState(ids, tabState, state.peekSessionId) : tabState
  ));
}
