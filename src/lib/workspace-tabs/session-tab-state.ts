import type { Tab } from '@/types/tab';
import type { TabPanelData } from '@/types/panel';

export type SessionTabState = 'closed' | 'open' | 'current';

/** Tab membership is scoped to the visible tab bar, including every split pane. */
export function getSessionTabState(
  sessionIds: readonly string[],
  tabs: readonly Tab[],
  activeTabId: string,
  tabPanels: Readonly<Record<string, TabPanelData>>,
): SessionTabState {
  if (sessionIds.length === 0) return 'closed';
  let result: SessionTabState = 'closed';
  for (const tab of tabs) {
    const data = tabPanels[tab.id];
    if (!data) continue;
    const focusedSessionId = data.panels[data.activePanelId]?.sessionId;
    if (tab.id === activeTabId && focusedSessionId && sessionIds.includes(focusedSessionId)) {
      return 'current';
    }
    if (Object.values(data.panels).some((panel) => panel.sessionId && sessionIds.includes(panel.sessionId))) {
      result = 'open';
    }
  }
  return result;
}

/**
 * Full-board Peek keeps the tab workspace mounted but hidden, so its focused tab
 * is merely open. Only the Session shown in the Peek dialog is current.
 */
export function getPeekSessionTabState(
  sessionIds: readonly string[],
  tabState: SessionTabState,
  peekSessionId: string | null,
): SessionTabState {
  if (peekSessionId && sessionIds.includes(peekSessionId)) return 'current';
  return tabState === 'current' ? 'open' : tabState;
}

/** Keep a navigation cue on the parent when the current child is capped or collapsed. */
export function getSessionTabGroupState(
  groupState: SessionTabState,
  visibleChildState: SessionTabState,
  expanded: boolean,
): SessionTabState {
  return expanded && visibleChildState === 'current' ? 'open' : groupState;
}
