import type { ProviderBackgroundActivity } from '@/lib/cli/providers/provider-contract';
import { refreshSessionDiffStateInBackground } from '@/lib/git/session-diff-refresh';
import { wsServer } from '@/lib/ws/server';
import { terminalManager } from './shared-terminal-manager';

type SessionStatus = 'running' | 'completed' | 'idle';

/**
 * The state to publish for a daemon-run session, or null when what is shown
 * already agrees. Only a turn seen running can complete: attaching to a job that
 * finished earlier must not announce it again.
 */
export function resolveBackgroundActivityStatus(
  current: string | undefined,
  activity: ProviderBackgroundActivity,
): SessionStatus | null {
  if (activity.active) return current === 'running' ? null : 'running';
  if (current === 'running') return 'completed';
  return current === undefined ? 'idle' : null;
}

/** Publishes daemon-reported activity the way a hook would for a foreground PTY. */
export function publishBackgroundSessionActivity(options: {
  terminalId: string;
  userId: string;
  activity: ProviderBackgroundActivity;
}): void {
  const { terminalId, userId, activity } = options;
  const sessionId = terminalManager.getSessionIdForTerminal(terminalId, userId);
  if (!sessionId) return;
  const status = resolveBackgroundActivityStatus(
    terminalManager.getSessionStateForSession(sessionId, userId)?.status,
    activity,
  );
  if (!status) return;
  const message = {
    type: 'session_state',
    sessionId,
    terminalId,
    status,
    hookEvent: 'BackgroundActivity',
    stateAt: Date.now(),
    ...(status === 'completed' && activity.preview ? { preview: activity.preview } : {}),
  } as const;
  if (!terminalManager.recordSessionState(message, userId)) return;
  wsServer.sendToUser(userId, message);
  if (status === 'completed') {
    refreshSessionDiffStateInBackground(sessionId, userId, 'background session completion');
  }
}
