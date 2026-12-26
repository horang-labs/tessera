import fs from 'node:fs';
import { getFilesystemPathModule } from '@/lib/filesystem/host-path';
import logger from '@/lib/logger';
import type {
  ProviderBackgroundActivity,
  ProviderBackgroundActivityObserverOptions,
} from '../provider-contract';
import { resolveClaudeJobsDir } from './terminal-session-observer';

const DEFAULT_POLL_INTERVAL_MS = 1_000;

/**
 * Reads what the daemon says one job is doing. `tempo` is `active` only while a
 * turn is computing; `idle` and `blocked` both mean the turn is over, and
 * `needs` then names what the job wants from the user. `state` is not usable
 * here: it stays `working` after a turn ends.
 */
export function parseClaudeJobActivity(
  raw: string,
  providerSessionId: string,
): ProviderBackgroundActivity | null {
  let state: Record<string, unknown>;
  try {
    state = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  // The directory is named by the first 8 characters only, so the full id has to
  // match — another conversation may share the prefix.
  if (state.sessionId !== providerSessionId && state.resumeSessionId !== providerSessionId) return null;
  if (typeof state.tempo !== 'string') return null;
  const active = state.tempo === 'active';
  const needs = typeof state.needs === 'string' ? state.needs.trim() : '';
  return { active, ...(!active && needs ? { preview: needs } : {}) };
}

/**
 * Follows a conversation that Claude's daemon runs and the PTY only attaches to.
 * The daemon has no `TESSERA_*` environment, so none of the injected hooks reach
 * this server and `state.json` is the only activity signal.
 *
 * Polls one small file instead of watching it: across a bridge the file is on
 * the agent's filesystem, where Windows gets no change events. The last known
 * activity is reported on every poll, so a report the terminal could not take
 * yet (still starting, interrupt settling) is offered again.
 */
export function createClaudeBackgroundActivityObserver(
  options: ProviderBackgroundActivityObserverOptions & {
    /** Overrides the jobs root (tests). */
    jobsDir?: string;
    pollIntervalMs?: number;
  },
): { dispose(): void } {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let filePath: string | null = null;
  let fileVersion = '';
  let activity: ProviderBackgroundActivity | null = null;

  const poll = async (): Promise<void> => {
    try {
      if (!filePath) {
        const jobsDir = await resolveClaudeJobsDir({
          environment: options.environment,
          jobsDir: options.jobsDir,
        });
        filePath = getFilesystemPathModule(jobsDir)
          .join(jobsDir, options.providerSessionId.slice(0, 8), 'state.json');
      }
      const stat = await fs.promises.stat(filePath);
      const version = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
      if (version !== fileVersion) {
        const next = parseClaudeJobActivity(
          await fs.promises.readFile(filePath, 'utf8'),
          options.providerSessionId,
        );
        // A half-written file parses to null; keep the version stale to reread it.
        if (next) {
          activity = next;
          fileVersion = version;
        }
      }
    } catch (error) {
      // Mid-replace or already removed. A removed job also ends the attach
      // process, and the runtime exit clears the indicator.
      logger.debug({ error }, 'Claude background job state unavailable');
    }
    if (disposed) return;
    try {
      if (activity) options.onActivity(activity);
    } catch (error) {
      logger.warn({ error }, 'Claude background activity could not be published');
    }
    timer = setTimeout(() => void poll(), options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    timer.unref?.();
  };
  void poll();

  return {
    dispose: () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
