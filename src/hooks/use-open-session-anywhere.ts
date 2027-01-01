'use client';

import { useCallback } from 'react';
import { toast } from '@/stores/notification-store';
import { useTabStore } from '@/stores/tab-store';
import { useBoardStore } from '@/stores/board-store';
import { useSettingsStore } from '@/stores/settings-store';
import { useI18n } from '@/lib/i18n';
import { useMasterStore } from '@/stores/master-store';
import { activateSessionPanel } from '@/lib/session/focus-session-panel';
import { getRenderedViewMode } from '@/lib/viewport/rendered-view-mode';
import { switchToSessionProject } from '@/lib/session/switch-session-project';
import { useSessionNavigation } from '@/hooks/use-session-navigation';
import { getSessionOriginProjectId } from '@/lib/projects/origin-project-representation';

/**
 * Open a Session from a surface outside any Project view (notification bell,
 * favorites panel). The Session may belong to another Project, so that Project
 * comes into scope first. Resolves false when nothing was opened.
 */
export function useOpenSessionAnywhere(): (sessionId: string) => Promise<boolean> {
  const { t } = useI18n();
  const { materializeSession, viewSession } = useSessionNavigation();

  return useCallback(async (sessionId: string) => {
    const session = await materializeSession(sessionId);
    if (!session) {
      toast.error(t('errors.sessionNotFound'));
      return false;
    }

    // Otherwise it opens in a tab belonging to the project currently on screen.
    if (!switchToSessionProject(getSessionOriginProjectId(session))) {
      return false;
    }

    useMasterStore.getState().stepAside();
    // Kanban peek mode: open the session in the board peek panel instead of a tab.
    // The rendered mode, not the stored one: a phone shows the list, so a peek
    // opened here would have nothing rendering it and the tap would do nothing.
    const peekMode = useSettingsStore.getState().settings.kanbanSessionOpenMode === 'peek';
    if (getRenderedViewMode() === 'board' && peekMode) {
      useBoardStore.getState().openSessionPeek(sessionId);
      return true;
    }

    // Tab-aware session focus: use findSessionLocation (same as sidebar click handler)
    const tabStore = useTabStore.getState();
    const location = tabStore.findSessionLocation(sessionId);
    if (location) {
      activateSessionPanel(sessionId, { location });
    } else {
      // Session not in any tab/panel — open it without changing the project filter.
      tabStore.openPreview(sessionId);
      void viewSession(session);
    }
    return true;
  }, [materializeSession, t, viewSession]);
}
