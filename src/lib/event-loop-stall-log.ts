import fsp from 'node:fs/promises';
import path from 'node:path';
import logger from '@/lib/logger';
import { getTesseraDataPath } from '@/lib/tessera-data-dir';

/**
 * Records every time the server's event loop was blocked, apart from the main
 * log, which rotates away within days. Typing goes through this same loop, so
 * these are the moments the whole app felt frozen. Entries hold operation names
 * only: no message content, file paths or session IDs.
 */

const CHECK_INTERVAL_MS = 200;
const STALL_THRESHOLD_MS = 500;
const RECENT_WINDOW_MS = 2_000;
const MAX_RECENT = 20;
/** Two generations of this size: years at ordinary rates, and never more than 40 MB. */
const MAX_FILE_BYTES = 20 * 1024 * 1024;

const recent: Array<{ at: number; label: string }> = [];
const running = new Map<symbol, string>();

/** Note an operation by name. Returns a function to call when it finishes. */
export function noteServerActivity(label: string): () => void {
  const at = performance.now();
  const last = recent.at(-1);
  // Keystrokes repeat one label; keep them from pushing everything else out.
  if (last?.label === label) last.at = at;
  else recent.push({ at, label });
  if (recent.length > MAX_RECENT) recent.shift();
  const key = Symbol(label);
  running.set(key, label);
  return () => { running.delete(key); };
}

/** `/api/sessions/<uuid>/archive` → `/api/sessions/:id/archive` */
export function describeRequest(method: string | undefined, url: string | undefined): string {
  const pathname = (url ?? '').split('?')[0].split('/').map((segment) => (
    segment.length > 24 || /[%\d]/.test(segment) ? ':id' : segment
  )).join('/');
  return `${method ?? '?'} ${pathname}`;
}

export async function appendStallRecord(
  filePath: string,
  record: object,
  maxFileBytes = MAX_FILE_BYTES,
): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const size = await fsp.stat(filePath).then((stat) => stat.size, () => 0);
  if (size >= maxFileBytes) await fsp.rename(filePath, `${filePath}.1`);
  await fsp.appendFile(filePath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

export function startEventLoopStallLog(
  filePath = getTesseraDataPath('logs', 'event-loop-stalls.jsonl'),
): () => void {
  let previous = performance.now();
  let previousCpu = process.cpuUsage();
  let writing = Promise.resolve();
  const timer = setInterval(() => {
    const now = performance.now();
    const cpu = process.cpuUsage();
    const blockedMs = Math.round(now - previous - CHECK_INTERVAL_MS);
    if (blockedMs >= STALL_THRESHOLD_MS) {
      const since = previous - RECENT_WINDOW_MS;
      const record = {
        at: new Date().toISOString(),
        blockedMs,
        // Near blockedMs: computation. Far below it: waiting on files or a
        // process, or the computer was asleep.
        cpuMs: Math.round((cpu.user + cpu.system - previousCpu.user - previousCpu.system) / 1000),
        running: [...new Set(running.values())].slice(0, MAX_RECENT),
        recent: recent.filter((entry) => entry.at >= since).map((entry) => entry.label),
      };
      writing = writing
        .then(() => appendStallRecord(filePath, record))
        .catch((error) => logger.warn({ error }, 'Event loop stall could not be recorded'));
    }
    previous = now;
    previousCpu = cpu;
  }, CHECK_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
