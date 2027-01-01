import logger from '@/lib/logger';

/** Server-side view of the signals the UI receives about a Session's work. */
export type SessionActivity =
  | {
      kind: 'state';
      userId: string;
      sessionId: string;
      status: string;
      hookEvent: string;
      stateAt: number;
      preview?: string;
    }
  | { kind: 'runtime'; userId: string; sessionId: string; running: boolean }
  | { kind: 'rebound'; userId: string; previousSessionId: string; sessionId: string };

type SessionActivityObserver = (activity: SessionActivity) => void;

// The custom server and Next route handlers load separate module instances.
const OBSERVERS_KEY = Symbol.for('tessera.sessionActivityObservers');
const shared = globalThis as unknown as Record<symbol, Set<SessionActivityObserver> | undefined>;
const observers = (shared[OBSERVERS_KEY] ??= new Set<SessionActivityObserver>());

export function observeSessionActivity(observer: SessionActivityObserver): () => void {
  observers.add(observer);
  return () => observers.delete(observer);
}

/** An observer's failure never reaches the PTY or the hook that reported the change. */
export function reportSessionActivity(activity: SessionActivity): void {
  for (const observer of observers) {
    try {
      observer(activity);
    } catch (error) {
      logger.warn({ error, kind: activity.kind }, 'Session activity observer failed');
    }
  }
}
