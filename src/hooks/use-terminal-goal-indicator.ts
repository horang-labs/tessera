'use client';

import { useCallback } from 'react';
import {
  selectTerminalGoalIndicator,
  useTerminalGoalStore,
  type TerminalGoalIndicator,
} from '@/stores/terminal-goal-store';
import { useAnyProjectViewSessionUnread } from './use-project-view-session-unread';

/** Goal state for one session's status dot. */
export function useTerminalGoalIndicator(sessionId: string): TerminalGoalIndicator {
  return useTerminalGoalStore(selectTerminalGoalIndicator(sessionId));
}

type GoalState = Parameters<ReturnType<typeof selectTerminalGoalIndicator>>[0];

/** A string, so the selector result compares by value. */
function endedSessionIdsKey(
  state: GoalState,
  sessionIds: readonly string[],
  ending: 'achieved' | 'failed',
): string {
  return sessionIds
    .filter((sessionId) => selectTerminalGoalIndicator(sessionId)(state) === ending)
    .join('\0');
}

function splitIds(key: string): string[] {
  return key ? key.split('\0') : [];
}

/**
 * Goal state for a dot standing for several sessions (a tab, a worktree row).
 * A running goal wins. An ended goal only counts while its own session is
 * unread: the dot says "this goal finished, go read it", so a read session's
 * finished goal must not color another session's unread turn.
 */
export function useAnyTerminalGoalIndicator(
  sessionIds: readonly string[],
  unreadExcludeSessionId?: string | null,
): TerminalGoalIndicator {
  const live = useTerminalGoalStore(useCallback((state) => {
    let indicator: TerminalGoalIndicator = null;
    for (const sessionId of sessionIds) {
      const next = selectTerminalGoalIndicator(sessionId)(state);
      if (next === 'active') return 'active';
      if (next === 'paused') indicator = next;
    }
    return indicator;
  }, [sessionIds]));
  const achievedKey = useTerminalGoalStore(useCallback(
    (state) => endedSessionIdsKey(state, sessionIds, 'achieved'),
    [sessionIds],
  ));
  const failedKey = useTerminalGoalStore(useCallback(
    (state) => endedSessionIdsKey(state, sessionIds, 'failed'),
    [sessionIds],
  ));
  const achievedUnread = useAnyProjectViewSessionUnread(splitIds(achievedKey), unreadExcludeSessionId);
  const failedUnread = useAnyProjectViewSessionUnread(splitIds(failedKey), unreadExcludeSessionId);
  if (live === 'active') return 'active';
  if (failedUnread) return 'failed';
  if (achievedUnread) return 'achieved';
  return live;
}
