'use client';

import { useCallback, useEffect, useRef } from 'react';
import { useSessionNavigation } from '@/hooks/use-session-navigation';
import { useI18n } from '@/lib/i18n';
import { openSessionSurface } from '@/lib/session/open-session-surface';
import { getElectronPlatform } from '@/lib/workspace-tabs/file-path-actions';
import { handleWorkspaceFileRequest } from '@/lib/workspace-tabs/workspace-file-request-handler';
import { wsClient } from '@/lib/ws/client';
import type { WorkspaceFileRequestOutcome } from '@/lib/ws/message-types';
import { useBoardStore } from '@/stores/board-store';
import { useMasterStore } from '@/stores/master-store';
import { toast } from '@/stores/notification-store';

/** Open a Session named outside the sidebar, reporting problems as toasts. */
export function useShowNamedSession(): (sessionId: string) => Promise<boolean> {
  const { t } = useI18n();
  const { materializeSession, viewSession } = useSessionNavigation();
  const latest = useRef({ materializeSession, viewSession, t });
  useEffect(() => {
    latest.current = { materializeSession, viewSession, t };
  });

  return useCallback(async (sessionId) => {
    const { materializeSession: materialize, viewSession: view, t: translate } = latest.current;
    const result = await openSessionSurface(sessionId, {
      materializeSession: materialize,
      viewSession: view,
    });
    if (result.status === 'opened') useMasterStore.getState().stepAside();
    if (result.status === 'not_found') toast.error(translate('errors.sessionNotFound'));
    if (result.status === 'opened' && result.historyLoad) {
      result.historyLoad.catch(() => toast.error(translate('errors.sessionLoadFailed')));
    }
    return result.status === 'opened';
  }, []);
}

/**
 * Show a Session when the Tessera CLI asks for it (`tessera session open`).
 *
 * Every window of the user receives the request. The desktop app always takes
 * it: Windows reports a window merely covered by another app as hidden, and the
 * user often switches away while the agent searches. A browser takes it only
 * while visible, so a phone in a pocket does not jump to another Session. The
 * answer tells the CLI whether anything was shown.
 */
export function SessionOpenRequestListener() {
  const showSession = useShowNamedSession();

  useEffect(() => wsClient.subscribeServerMessages((message) => {
    if (message.type !== 'session_open_request') return;
    if (getElectronPlatform() === null && document.visibilityState !== 'visible') {
      wsClient.respondSessionOpen(message.openId, false);
      return;
    }
    void (async () => {
      let opened = false;
      try {
        opened = await showSession(message.sessionId);
      } finally {
        wsClient.respondSessionOpen(message.openId, opened);
      }
    })();
  }), [showSession]);

  return null;
}

/**
 * Show or close a file when the Tessera CLI asks for it (`tessera file open`).
 *
 * Only a window already showing the calling Session acts, so a file never
 * appears in a window the user is using for something else. When no window
 * shows it, the server asks again with `reveal`.
 */
export function WorkspaceFileRequestListener() {
  const showSession = useShowNamedSession();

  useEffect(() => wsClient.subscribeServerMessages((message) => {
    if (message.type !== 'workspace_file_request') return;
    void (async () => {
      let outcome: WorkspaceFileRequestOutcome = 'declined';
      try {
        // Closing also applies to a hidden browser tab; opening there would show nothing.
        const visible = getElectronPlatform() !== null || document.visibilityState === 'visible';
        if (!visible && message.action === 'open') return;
        if (message.reveal && !await showSession(message.sessionId)) return;
        outcome = handleWorkspaceFileRequest(message);
      } finally {
        wsClient.respondWorkspaceFile(message.openId, outcome);
      }
    })();
  }), [showSession]);

  return null;
}

/**
 * Open the Session a phone notification linked to (`/chat?session=<id>`).
 *
 * Waits until a Project is selected: before that, startup would still pick one
 * itself and move away from the Session that was just opened.
 */
export function SessionLinkOpener({ projectsLoaded }: { projectsLoaded: boolean }) {
  const showSession = useShowNamedSession();
  const ready = useBoardStore((state) => state.selectedProjectDir !== null) && projectsLoaded;

  useEffect(() => {
    if (!ready) return;
    const url = new URL(window.location.href);
    const sessionId = url.searchParams.get('session');
    if (!sessionId) return;
    // Removed first, so a reload stays on whatever the user moved to since.
    url.searchParams.delete('session');
    window.history.replaceState(window.history.state, '', url);
    void showSession(sessionId).catch(() => undefined);
  }, [ready, showSession]);

  return null;
}
