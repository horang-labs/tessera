import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import logger from '@/lib/logger';
import { getTesseraDataPath } from '@/lib/tessera-data-dir';
import type { PiMessage } from './pi';
import {
  MASTER_EFFORTS,
  MASTER_MODELS,
  type MasterConfig,
  type MasterDecision,
  type MasterEntry,
  type MasterHealth,
  type MasterJob,
  type MasterNote,
  type MasterSurface,
  type MasterTask,
} from './types';

const SAVE_DELAY_MS = 300;
const MAX_ENTRIES = 400;
const MAX_TASKS = 100;
const MAX_CLOSED_JOBS = 100;

/** Something the Master still has to hear about. Saved before it is delivered. */
export interface MasterInput {
  id: string;
  at: number;
  kind: 'user' | 'event';
  text: string;
  surface: MasterSurface;
  /** The job this is about, which the Master is then looking at. */
  jobId?: string;
  images?: Array<{ path: string; mimeType: string }>;
}

export interface StoredTask extends MasterTask {
  /** The Master gave this task work and has not heard the outcome yet. */
  awaiting: boolean;
  /** Where the work was asked for; its outcome is reported there. */
  surface?: MasterSurface;
  model?: string;
  /** The commit the work started from. */
  startCommit?: string;
  /** What earlier looks at this Session found, oldest first. */
  looks?: MasterHealth[];
  /** The Master was told about the trouble the last looks found. */
  troubleReported?: boolean;
}

export interface StoredJob extends MasterJob {
  /** When the Master was last reminded that nothing is happening here. */
  remindedAt?: number;
}

export interface StoredDecision extends MasterDecision {
  surface: MasterSurface;
  telegramMessageId?: number;
}

export interface StoredTelegram {
  botUsername: string;
  chatId: number;
  senderId: number;
  name: string;
  /** The pinned message that shows how things stand. */
  board?: { messageId: number; text: string };
  /** Which job recent messages were about, so a reply reaches it. */
  messageJobs?: Array<[messageId: number, jobId: string]>;
}

export interface StoredMaster {
  version: 1;
  config: MasterConfig;
  entries: MasterEntry[];
  messages: PiMessage[];
  jobs: StoredJob[];
  tasks: StoredTask[];
  decisions: StoredDecision[];
  pending: MasterInput[];
  notes: MasterNote[];
  /** True while the Master was answering, to notice a cut-off turn after a restart. */
  running: boolean;
  /** Runs started by events since the user last said something. */
  unattendedRuns: number;
  telegram: StoredTelegram | null;
  telegramOffset: { botUsername: string; value: number } | null;
}

export function createEmptyMaster(): StoredMaster {
  return {
    version: 1,
    config: { model: 'opus', effort: 'medium', telegramReports: true, proactive: true },
    entries: [],
    messages: [],
    jobs: [],
    tasks: [],
    decisions: [],
    pending: [],
    notes: [],
    running: false,
    unattendedRuns: 0,
    telegram: null,
    telegramOffset: null,
  };
}

export function normalizeMasterConfig(value: unknown, fallback: MasterConfig): MasterConfig {
  const input = (value ?? {}) as Partial<Record<keyof MasterConfig, unknown>>;
  const flag = (key: 'telegramReports' | 'proactive') => (
    typeof input[key] === 'boolean' ? input[key] : fallback[key]
  );
  return {
    model: MASTER_MODELS.find((model) => model === input.model) ?? fallback.model,
    effort: MASTER_EFFORTS.find((effort) => effort === input.effort) ?? fallback.effort,
    telegramReports: flag('telegramReports'),
    proactive: flag('proactive'),
  };
}

/** One JSON file per user, private to the account and replaced in one step. */
export class MasterStore {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writing: Promise<void> = Promise.resolve();

  private constructor(
    private readonly file: string,
    readonly data: StoredMaster,
  ) {}

  static async open(userId: string): Promise<MasterStore> {
    const file = getTesseraDataPath('master', `state-${encodeURIComponent(userId)}.json`);
    const empty = createEmptyMaster();
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new MasterStore(file, empty);
      throw error;
    }
    try {
      const saved = JSON.parse(text) as Partial<StoredMaster>;
      return new MasterStore(file, {
        ...empty,
        ...saved,
        config: normalizeMasterConfig(saved.config, empty.config),
      });
    } catch {
      // Keep the unreadable file for recovery instead of overwriting it.
      await rename(file, `${file}.broken`).catch(() => undefined);
      logger.error('The Master state was unreadable and has been set aside');
      return new MasterStore(file, empty);
    }
  }

  save(): void {
    this.timer ??= setTimeout(() => void this.flush(), SAVE_DELAY_MS);
  }

  /** Resolves once everything changed so far is on disk. */
  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.writing = this.writing.then(() => this.write()).catch((error) => {
      logger.error({ error }, 'The Master state could not be saved');
    });
    return this.writing;
  }

  private async write(): Promise<void> {
    const { data } = this;
    data.entries = data.entries.slice(-MAX_ENTRIES);
    const closed = data.jobs.filter((job) => job.state !== 'active');
    if (closed.length > MAX_CLOSED_JOBS) {
      const oldest = new Set(closed.slice(0, closed.length - MAX_CLOSED_JOBS));
      data.jobs = data.jobs.filter((job) => !oldest.has(job));
    }
    const jobs = new Map(data.jobs.map((job) => [job.id, job]));
    data.tasks = data.tasks.filter((task) => jobs.has(task.jobId));
    if (data.tasks.length > MAX_TASKS) {
      const finished = data.tasks.filter((task) => jobs.get(task.jobId)?.state !== 'active');
      const excess = new Set(finished.slice(0, data.tasks.length - MAX_TASKS));
      data.tasks = data.tasks.filter((task) => !excess.has(task));
    }
    const temporary = `${this.file}.${process.pid}.tmp`;
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporary, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, this.file);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }
}
