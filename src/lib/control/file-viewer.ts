import * as fs from 'fs/promises';
import { getAgentEnvironment } from '@/lib/cli/spawn-cli';
import { getSession } from '@/lib/db/sessions';
import { resolveSessionWorkspaceFilesystemRoot } from '@/lib/session/session-workspace-root';
import { terminalManager } from '@/lib/terminal/shared-terminal-manager';
import { resolveDisplayedFile } from '@/lib/workspace-files/displayed-file-path';
import { withFsDeadline } from '@/lib/workspace-files/workspace-file-io';
import { wsServer } from '@/lib/ws/server';
import { requestWorkspaceFile } from '@/lib/ws/workspace-file-requests';
import { ControlOperationError, type ControlFileViewer } from './service';
import { createRequiredControlUserIdResolver } from './required-user-context';

/** Show or close a file next to the calling Session in the user's Tessera windows. */
export function createWebSocketControlFileViewer(options: {
  resolveUserId?: () => Promise<string | undefined>;
  userId?: string;
  timeoutMs?: number;
}): ControlFileViewer {
  const requireUserId = createRequiredControlUserIdResolver(options);
  return {
    async show(request) {
      const userId = await requireUserId();
      // The CLI keeps the Session ID it was spawned with; `/clear` moves the pane on.
      const sessionId = terminalManager.getSessionReboundsForUser(userId)
        .find((rebound) => rebound.previousSessionId === request.sessionId)?.sessionId
        ?? request.sessionId;
      const session = getSession(sessionId);
      if (!session || session.deleted) {
        throw new ControlOperationError('SESSION_NOT_FOUND', 'Session not found.', 404, { sessionId });
      }
      const environment = await getAgentEnvironment(userId);
      const { displayPath, hostPath } = await resolveDisplayedFile({
        path: request.path,
        cwd: request.cwd,
        environment,
        workspaceRoot: await resolveSessionWorkspaceFilesystemRoot(sessionId, {
          agentEnvironment: environment,
        }),
      });
      if (request.action === 'open') {
        const isFile = await withFsDeadline(fs.stat(hostPath)).then((stat) => stat.isFile(), () => false);
        if (!isFile) {
          throw new ControlOperationError(
            'FILE_NOT_FOUND', 'The path is not an existing file.', 404, { path: displayPath },
          );
        }
      }

      const ask = (reveal: boolean) => requestWorkspaceFile({
        userId,
        sessionId,
        path: displayPath,
        action: request.action,
        side: request.side,
        reveal,
        sendToUser: (id, message) => wsServer.sendToUser(id, message),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      });
      let result = await ask(false);
      // Only when no window is showing the Session may one be switched to it.
      if (request.action === 'open' && result.outcome === 'declined' && result.deliveredClients > 0) {
        result = await ask(true);
      }

      const details = { path: displayPath };
      switch (result.outcome) {
        case 'side':
        case 'tab':
          return { path: displayPath, placement: result.outcome };
        case 'closed':
          return { path: displayPath, placement: null };
        case 'unsaved':
          throw new ControlOperationError(
            'FILE_HAS_UNSAVED_CHANGES', 'The user has unsaved edits in that file view.', 409, details,
          );
        case 'not_open':
          throw new ControlOperationError('FILE_NOT_OPEN', 'That file is not open in Tessera.', 409, details);
        default:
          throw new ControlOperationError(
            request.action === 'close' ? 'FILE_NOT_OPEN' : 'UI_UNAVAILABLE',
            request.action === 'close'
              ? 'No Tessera window has that file open.'
              : 'No visible Tessera window showed the file.',
            409,
            details,
          );
      }
    },
  };
}
