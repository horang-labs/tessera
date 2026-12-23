import { randomUUID } from 'node:crypto';
import type { ServerTransportMessage, WorkspaceFileRequestOutcome } from './message-types';

const RESPONSE_TIMEOUT_MS = 4_000;

/** What to report when windows disagree: the most informative answer first. */
const OUTCOME_PRIORITY: WorkspaceFileRequestOutcome[] = [
  'side', 'tab', 'unsaved', 'closed', 'not_open', 'declined',
];

interface PendingRequest {
  userId: string;
  expected: number;
  outcomes: WorkspaceFileRequestOutcome[];
  finish: () => void;
}

const pendingRequests = new Map<string, PendingRequest>();

/** Ask every window of the user to show or close a file, and report what happened. */
export function requestWorkspaceFile(options: {
  userId: string;
  sessionId: string;
  path: string;
  action: 'open' | 'close';
  side: boolean;
  /** Let a window that is not showing the Session bring it up first. */
  reveal: boolean;
  sendToUser: (userId: string, message: ServerTransportMessage) => number;
  timeoutMs?: number;
}): Promise<{ outcome: WorkspaceFileRequestOutcome; deliveredClients: number }> {
  const openId = randomUUID();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending: PendingRequest = {
      userId: options.userId,
      expected: 0,
      outcomes: [],
      finish: () => {
        if (!pendingRequests.delete(openId)) return;
        clearTimeout(timer);
        resolve({
          outcome: OUTCOME_PRIORITY.find((outcome) => pending.outcomes.includes(outcome)) ?? 'declined',
          deliveredClients: pending.expected,
        });
      },
    };
    pendingRequests.set(openId, pending);
    pending.expected = options.sendToUser(options.userId, {
      type: 'workspace_file_request',
      openId,
      sessionId: options.sessionId,
      path: options.path,
      action: options.action,
      side: options.side,
      reveal: options.reveal,
    });
    if (pending.expected === 0) {
      pending.finish();
      return;
    }
    timer = setTimeout(pending.finish, options.timeoutMs ?? RESPONSE_TIMEOUT_MS);
  });
}

export function resolveWorkspaceFileResponse(
  userId: string,
  openId: string,
  outcome: WorkspaceFileRequestOutcome,
): void {
  const pending = pendingRequests.get(openId);
  if (!pending || pending.userId !== userId || !OUTCOME_PRIORITY.includes(outcome)) return;
  pending.outcomes.push(outcome);
  if (outcome === 'side' || outcome === 'tab' || pending.outcomes.length >= pending.expected) {
    pending.finish();
  }
}
