import { randomUUID } from 'node:crypto';
import type { MasterStore, StoredDecision, StoredJob } from './store';
import type { MasterCriterion, MasterJobEvent, MasterSurface } from './types';

const MAX_EVENTS = 40;
const MAX_EVENT_TEXT = 200;

export interface JobBookListener {
  changed(): void;
  decisionOpened(decision: StoredDecision): void;
  decisionClosed(decision: StoredDecision, answer: string | null): void;
}

/** The outcomes the user asked for, and the questions only the user can settle. */
export class JobBook {
  constructor(
    private readonly store: MasterStore,
    private readonly listener: JobBookListener,
  ) {}

  list(): StoredJob[] {
    return this.store.data.jobs;
  }

  get(id: string | undefined): StoredJob | undefined {
    return this.store.data.jobs.find((job) => job.id === id);
  }

  require(id: string): StoredJob {
    const job = this.get(id);
    if (!job) {
      const known = this.list().filter((item) => item.state === 'active').map((item) => item.id);
      throw new Error(`There is no job ${id}. ${known.length > 0 ? `Open jobs: ${known.join(', ')}.` : 'Create it with open_job.'}`);
    }
    return job;
  }

  open(job: Pick<StoredJob, 'id' | 'title' | 'goal'> & Partial<StoredJob>): StoredJob {
    if (this.get(job.id)) throw new Error(`A job ${job.id} already exists. Use it, or choose another ID.`);
    const now = Date.now();
    const opened: StoredJob = {
      criteria: [], state: 'active', putAway: false, createdAt: now, updatedAt: now, events: [], ...job,
    };
    this.store.data.jobs.push(opened);
    this.listener.changed();
    return opened;
  }

  /** An ID for work that reached a Session without the Master planning it. */
  freeId(base: string): string {
    const slug = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
    return `${slug || 'job'}-${randomUUID().slice(0, 4)}`;
  }

  update(job: StoredJob, patch: Partial<StoredJob>): void {
    Object.assign(job, patch, { updatedAt: Date.now() });
    this.listener.changed();
  }

  log(jobId: string | undefined, kind: MasterJobEvent['kind'], text = ''): void {
    const job = this.get(jobId);
    if (!job) return;
    const note = text.replace(/\s+/g, ' ').trim().slice(0, MAX_EVENT_TEXT);
    job.events = [...job.events, { at: Date.now(), kind, ...(note ? { text: note } : {}) }].slice(-MAX_EVENTS);
    this.update(job, {});
  }

  /** More work on a finished job: what was shown before has to be shown again. */
  reopen(job: StoredJob): void {
    if (job.state === 'active') return;
    job.criteria = job.criteria.map(({ text }) => ({ text }));
    this.update(job, { state: 'active', outcome: undefined, putAway: false });
    this.log(job.id, 'reopened');
  }

  finish(job: StoredJob, outcome: string, checks: MasterCriterion[]): void {
    const waiting = this.decisions().find((decision) => decision.jobId === job.id);
    if (waiting) {
      throw new Error(`The user has not settled "${waiting.question}" (${waiting.id}) yet. If they answered it in the conversation, call settle_decision first.`);
    }
    if (checks.length === 0 || checks.some((check) => !check.text || !check.evidence)) {
      throw new Error('Every check needs the criterion and the evidence that was actually seen.');
    }
    if (checks.length < job.criteria.length) {
      throw new Error(`This job is done only when all of these hold; give evidence for each, or keep working: ${job.criteria.map((item) => `"${item.text}"`).join(', ')}. If the user no longer wants one, change doneWhen with update_job.`);
    }
    this.update(job, { state: 'done', outcome, criteria: checks, next: undefined, putAway: false });
    this.log(job.id, 'done');
  }

  drop(job: StoredJob, reason: string): void {
    for (const decision of this.decisions().filter((item) => item.jobId === job.id)) this.close(decision, null);
    this.update(job, { state: 'dropped', outcome: reason, next: undefined, putAway: true });
    this.log(job.id, 'dropped', reason);
  }

  decisions(): StoredDecision[] {
    return this.store.data.decisions;
  }

  ask(decision: Omit<StoredDecision, 'id' | 'at'> & { surface: MasterSurface }): StoredDecision {
    const asked: StoredDecision = {
      id: randomUUID().replaceAll('-', '').slice(0, 12), at: Date.now(), ...decision,
    };
    this.store.data.decisions.push(asked);
    this.log(asked.jobId, 'asked', asked.question);
    this.listener.decisionOpened(asked);
    this.listener.changed();
    return asked;
  }

  /** `answer` is null when the question no longer matters. */
  close(decision: StoredDecision, answer: string | null): void {
    this.store.data.decisions = this.decisions().filter((item) => item !== decision);
    if (answer !== null) this.log(decision.jobId, 'decided', answer);
    this.listener.decisionClosed(decision, answer);
    this.listener.changed();
  }
}
