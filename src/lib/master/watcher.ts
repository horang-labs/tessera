import { createHash } from 'node:crypto';
import logger from '@/lib/logger';
import type { AgentEnvironment } from '@/lib/settings/types';
import { terminalManager } from '@/lib/terminal/shared-terminal-manager';
import type { runClaudeStep } from './claude-step';
import { comparePullRequests, readPullRequest, type PullRequestChange } from './facts';
import type { JobBook } from './jobs';
import { LOOK_PROMPT } from './prompt';
import type { StoredTask } from './store';
import type { TaskTracker } from './tasks';
import type { MasterHealth } from './types';

const MINUTE = 60_000;
const TICK_MS = 20_000;
const LOOK_INTERVAL_MS = readInterval('TESSERA_MASTER_LOOK_INTERVAL_MS', 4 * MINUTE);
const PULL_REQUEST_INTERVAL_MS = readInterval('TESSERA_MASTER_PR_INTERVAL_MS', 2 * MINUTE);
/** A pull request nobody touches is no longer worth asking GitHub about. */
const PULL_REQUEST_LIFETIME_MS = 7 * 24 * 60 * MINUTE;
const MAX_LOOKS = 40;
const KEPT_LOOKS = 5;
const SCREEN_LINES = 90;
const MAX_SCREEN_CHARS = 8_000;

function readInterval(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 5_000 ? value : fallback;
}

interface WatcherOptions {
  userId: string;
  tasks: TaskTracker;
  jobs: JobBook;
  enabled(): boolean;
  environment(): Promise<AgentEnvironment>;
  runStep: typeof runClaudeStep;
  lifetime: AbortSignal;
  changed(): void;
  onTrouble(task: StoredTask, health: MasterHealth): void;
  onPullRequest(task: StoredTask, changes: PullRequestChange[]): void;
}

/** Looks after handed-out work between the signals Sessions send by themselves. */
export class WorkWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private readonly lastScreen = new Map<string, string>();
  private readonly lookCount = new Map<string, number>();
  private readonly nextPullRequestRead = new Map<string, number>();

  constructor(private readonly options: WatcherOptions) {}

  start(): void {
    this.timer ??= setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    this.options.lifetime.addEventListener('abort', () => {
      if (this.timer) clearInterval(this.timer);
    }, { once: true });
  }

  /** One thing at a time, so watching never competes with the work itself. */
  async tick(): Promise<void> {
    if (this.busy || this.options.lifetime.aborted || !this.options.enabled()) return;
    this.busy = true;
    try {
      const now = Date.now();
      for (const task of [...this.options.tasks.list()]) {
        if (this.options.lifetime.aborted) return;
        if (task.kind !== 'session') continue;
        if (this.isLookDue(task, now)) await this.look(task);
        if (this.isPullRequestDue(task, now)) await this.followPullRequest(task);
      }
    } catch (error) {
      logger.warn({ error }, 'Handed-out work could not be looked at');
    } finally {
      this.busy = false;
    }
  }

  private isLookDue(task: StoredTask, now: number): boolean {
    return task.state === 'running' && task.awaiting && !task.id.startsWith('preparing-')
      && now - Math.max(task.health?.at ?? 0, task.updatedAt) >= LOOK_INTERVAL_MS
      && (this.lookCount.get(task.id) ?? 0) < MAX_LOOKS;
  }

  private async look(task: StoredTask): Promise<void> {
    const { tasks, jobs, userId } = this.options;
    const snapshot = await terminalManager.readSessionSnapshot(task.id, userId).catch(() => null);
    const screen = snapshot?.screen.split('\n').map((line) => line.trimEnd()).filter(Boolean)
      .slice(-SCREEN_LINES).join('\n').slice(-MAX_SCREEN_CHARS);
    if (!screen) return;
    const fingerprint = createHash('sha1').update(screen).digest('hex');
    const unchanged = this.lastScreen.get(task.id) === fingerprint;
    this.lastScreen.set(task.id, fingerprint);
    this.lookCount.set(task.id, (this.lookCount.get(task.id) ?? 0) + 1);
    const looks = task.looks ?? [];
    const minutes = (at: number) => Math.round((Date.now() - at) / MINUTE);
    const result = await this.options.runStep({
      userId,
      model: 'haiku',
      effort: 'low',
      systemPrompt: LOOK_PROMPT,
      messages: [{
        role: 'user',
        timestamp: Date.now(),
        content: [
          `Job: ${task.title}`,
          `Goal: ${jobs.get(task.jobId)?.goal ?? ''}`,
          `Working for ${minutes(task.updatedAt)} minutes.`,
          ...looks.map((look) => `Look ${minutes(look.at)} minutes ago: ${look.state}, ${look.headline}`),
          unchanged ? 'The screen has not changed at all since the last look.' : '',
          `<screen>\n${screen.replaceAll('</screen>', '')}\n</screen>`,
        ].filter(Boolean).join('\n'),
      }],
      tools: [],
      signal: this.options.lifetime,
    }).catch(() => null);
    const health = result && parseHealth(result.content
      .flatMap((block) => block.type === 'text' ? [block.text] : []).join(''));
    // The Session may have finished during the look.
    if (!health || tasks.get(task.id) !== task || task.state !== 'running') return;
    const before = task.health;
    task.health = health;
    task.looks = [...looks, health].slice(-KEPT_LOOKS);
    if (health.state === 'on_track') task.troubleReported = false;
    this.options.changed();
    // One bad look is often just a slow step.
    if (health.state !== 'on_track' && before && before.state !== 'on_track' && !task.troubleReported) {
      task.troubleReported = true;
      this.options.onTrouble(task, health);
    }
  }

  private isPullRequestDue(task: StoredTask, now: number): boolean {
    const pullRequest = task.facts?.pullRequest;
    return pullRequest?.state === 'open'
      // Sessions in one Worktree share its pull request; the newest stands for all.
      && this.options.tasks.list().filter((item) => item.facts?.pullRequest?.url === pullRequest.url).at(-1) === task
      && now - task.updatedAt < PULL_REQUEST_LIFETIME_MS
      && now >= (this.nextPullRequestRead.get(task.id) ?? 0);
  }

  private async followPullRequest(task: StoredTask): Promise<void> {
    this.nextPullRequestRead.set(task.id, Date.now() + PULL_REQUEST_INTERVAL_MS);
    const before = task.facts?.pullRequest;
    const after = await readPullRequest(
      task.id, await this.options.environment(), before?.number,
    );
    // While the answer was under way, the facts may have been read anew.
    if (!before || !after || !task.facts || task.facts.pullRequest !== before) return;
    if (after.number !== before.number) {
      task.facts.pullRequest = after;
      this.options.changed();
      return;
    }
    const changes = comparePullRequests(before, after);
    task.facts.pullRequest = after;
    this.options.changed();
    if (changes.length > 0) this.options.onPullRequest(task, changes);
  }
}

export function parseHealth(text: string): MasterHealth | null {
  const json = /\{[\s\S]*\}/.exec(text)?.[0];
  if (!json) return null;
  try {
    const value = JSON.parse(json) as { state?: unknown; headline?: unknown };
    const state = (['on_track', 'struggling', 'stuck'] as const).find((item) => item === value.state);
    if (!state || typeof value.headline !== 'string' || !value.headline.trim()) return null;
    return { state, headline: value.headline.replace(/\s+/g, ' ').trim().slice(0, 140), at: Date.now() };
  } catch {
    return null;
  }
}
