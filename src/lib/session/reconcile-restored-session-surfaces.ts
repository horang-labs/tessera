import { isSpecialSession } from '@/lib/constants/special-sessions';
import {
  getProjectViewOpenSessionIds,
  retireProjectViewSessionSurfaces,
} from '@/lib/projects/project-view-open-surfaces';
import { projectViewWorkspaceState } from '@/lib/projects/project-view-workspace-state-client';
import { useSessionStore } from '@/stores/session-store';
import type { UnifiedSession } from '@/types/chat';

const lookupsInFlight = new Set<string>();

/**
 * Settle open tabs whose Session no loaded list contains.
 *
 * Tabs are restored from this browser's storage, so a phone that was away while
 * a Session was archived or deleted elsewhere never saw the event that closes
 * its tab. Such a tab renders as an untitled "New Tab" in every Project. Ask the
 * server about each one: close it when the Session is gone or archived, the same
 * as archiving it here would, and load it when it merely was not listed yet
 * (a linked Worktree's Session before its Project's tasks load).
 *
 * Anything short of a definite answer keeps the tab: being offline must never
 * close the user's work.
 */
export async function reconcileRestoredSessionSurfaces(): Promise<void> {
  const unresolvedIds = getProjectViewOpenSessionIds().filter((sessionId) => (
    !isSpecialSession(sessionId)
    && !lookupsInFlight.has(sessionId)
    && !projectViewWorkspaceState.resolveSession(sessionId)
  ));
  await Promise.all(unresolvedIds.map(settleSessionSurface));
}

async function settleSessionSurface(sessionId: string): Promise<void> {
  lookupsInFlight.add(sessionId);
  try {
    const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      cache: 'no-store',
    });
    let session: UnifiedSession | undefined;
    if (response.ok) {
      ({ session } = await response.json() as { session?: UnifiedSession });
      if (!session) return;
    } else if (response.status !== 404
      || (await response.json() as { code?: string }).code !== 'SESSION_NOT_FOUND') {
      return;
    }

    // Another load, or the user opening it, may have settled it meanwhile.
    if (projectViewWorkspaceState.resolveSession(sessionId)) return;
    if (session && !session.archived) {
      useSessionStore.getState().retainSession(session);
    } else {
      retireProjectViewSessionSurfaces(sessionId);
    }
  } catch {
    // Unreachable server: keep the tab and ask again on the next Project load.
  } finally {
    lookupsInFlight.delete(sessionId);
  }
}
