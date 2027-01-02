import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { getAgentEnvironment } from '@/lib/cli/spawn-cli';
import type { ControlService } from '@/lib/control/service';
import { getProject } from '@/lib/db/projects';
import { getSession } from '@/lib/db/sessions';
import logger from '@/lib/logger';
import { readSessionCard } from '@/lib/session/session-summary';
import { observeSessionActivity } from '@/lib/terminal/session-activity-observers';
import { terminalManager } from '@/lib/terminal/shared-terminal-manager';
import { createClaudeStreamFn, readMasterFailure, runClaudeStep } from './claude-step';
import { isUsableAssistantMessage } from './claude-transcript';
import { describeFacts, describePullRequest, readFacts, type PullRequestChange } from './facts';
import { JobBook } from './jobs';
import { NoteBook } from './notes';
import {
  createPiAgent,
  type PiAgent,
  type PiAssistantMessage,
  type PiImage,
  type PiMessage,
  type PiText,
  type PiTool,
  type PiUserMessage,
} from './pi';
import { buildMasterPrompt, COMPACT_INSTRUCTION } from './prompt';
import {
  normalizeMasterConfig,
  type MasterInput,
  type MasterStore,
  type StoredDecision,
  type StoredJob,
  type StoredTask,
} from './store';
import { TaskTracker, type TaskReport } from './tasks';
import { createMasterTools } from './tools';
import { MAX_PICTURE_BYTES } from './types';
import type {
  MasterConfig,
  MasterEntry,
  MasterHealth,
  MasterJobPhase,
  MasterJobView,
  MasterNote,
  MasterNotice,
  MasterPicture,
  MasterServerMessage,
  MasterSnapshot,
  MasterState,
  MasterSurface,
  MasterTaskView,
  MasterTelegramView,
} from './types';
import { WorkWatcher } from './watcher';

const START_DELAY_MS = 400;
const EVENT_DELAY_MS = 1_500;
const DRAFT_INTERVAL_MS = 100;
const REFRESH_DELAY_MS = 2_000;
const MAX_STEPS = 80;
/** Runs without the user saying anything, before the Master stops and asks. */
const MAX_UNATTENDED_RUNS = 30;
const COMPACT_ABOVE_TOKENS = 120_000;
const KEEP_MESSAGES = 12;
/** Earlier pictures the Master still sees when the user comes back to them. */
const MAX_RECENT_PICTURES = 5;
const MAX_EVENT_CHARS = 8_000;
const SILENT = '[silent]';
/** An answer given along with one of these only says what is being done. */
const PROGRESS_TOOL = /^(start_|send_to_|press_|stop_|drop_|open_job|update_|save_|delete_|configure_|ask_|settle_)/;
/** A slow repository or GitHub must not hold up an answer. */
const FACTS_TIMEOUT_MS = 8_000;
const MAX_CLOSED_JOBS_SHOWN = 20;
const MAX_JOBS_DESCRIBED = 15;
const MAX_RELAYS_SHOWN = 10;
const RELAYS_SHOWN_MS = 3 * 24 * 60 * 60_000;

/** What the Telegram bridge offers the Master. */
export interface MasterMessenger {
  view(): MasterTelegramView;
  setTyping(active: boolean): void;
  /** `isQuiet`: worth reading, but not worth picking up the phone for. */
  sendEntry(entry: MasterEntry, isQuiet: boolean): void;
  /** Other people's text, word for word. Throws when it did not arrive. */
  relay(from: string, text: string): Promise<number[]>;
  refreshBoard(): void;
  openPermission(task: StoredTask): void;
  closePermission(requestId: string, outcome?: 'allowed' | 'denied'): void;
  openDecision(decision: StoredDecision): void;
  closeDecision(decision: StoredDecision, answer: string | null): void;
}

/** What the user has in front of them while writing. */
export interface MasterMessageContext {
  jobId?: string;
  sessionId?: string;
  /** The relayed message they reply to. */
  relayId?: string;
  /** Pictures shown with their message. */
  pictures?: MasterPicture[];
  /** Files that came with it, as the agents see them. */
  files?: string[];
}

const NO_MESSENGER: MasterMessenger = {
  view: () => ({ botUsername: null, pairedName: null, pairing: null, problem: null }),
  setTyping: () => undefined,
  sendEntry: () => undefined,
  relay: () => Promise.reject(new Error('The Master has no messenger.')),
  refreshBoard: () => undefined,
  openPermission: () => undefined,
  closePermission: () => undefined,
  openDecision: () => undefined,
  closeDecision: () => undefined,
};

export class MasterAgent {
  readonly tasks: TaskTracker;
  readonly jobs: JobBook;
  readonly notes: NoteBook;
  messenger: MasterMessenger = NO_MESSENGER;

  private readonly tools: PiTool[];
  private readonly lifetime = new AbortController();
  private readonly stopObserving: () => void;
  private agent: PiAgent | null = null;
  private working = false;
  private stopRequested = false;
  private answerFailed = false;
  private generation = 0;
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private draft = '';
  private draftTimer: ReturnType<typeof setTimeout> | null = null;
  private activeTool: string | null = null;
  private usedTools: string[] = [];
  /** Jobs the tools of this answer were used on. */
  private touchedJobs = new Set<string>();
  private answering: MasterInput[] = [];

  constructor(
    readonly userId: string,
    readonly store: MasterStore,
    control: ControlService,
    private readonly sendToUser: (message: MasterServerMessage) => void,
    private readonly runStep: typeof runClaudeStep = runClaudeStep,
  ) {
    const changed = () => { this.store.save(); this.publish(); };
    this.jobs = new JobBook(store, {
      changed,
      decisionOpened: (decision) => {
        this.addEntry({ kind: 'decision', text: decision.question, decisionId: decision.id });
        if (this.reachesTelegram(this.answering)) this.messenger.openDecision(decision);
      },
      decisionClosed: (decision, answer) => {
        const entry = store.data.entries.find((item) => item.decisionId === decision.id);
        if (entry) this.updateEntry(entry, { decisionId: undefined, answer: answer ?? undefined });
        this.messenger.closeDecision(decision, answer);
      },
    });
    this.notes = new NoteBook(store, (before, after) => {
      const note = (after ?? before)!;
      this.addEntry({
        kind: 'notice',
        notice: after ? 'note_saved' : 'note_removed',
        text: note.text,
        about: note.projectName,
        note: { id: note.id, before },
      });
    });
    this.tasks = new TaskTracker(store, {
      changed,
      report: (task, report) => this.receiveReport(task, report),
      permissionOpened: (task) => this.messenger.openPermission(task),
      permissionClosed: (requestId) => this.messenger.closePermission(requestId),
    });
    this.tools = createMasterTools({
      userId,
      control,
      callerContext: async () => ({ agentEnvironment: await getAgentEnvironment(userId) }),
      store,
      tasks: this.tasks,
      jobs: this.jobs,
      notes: this.notes,
      surface: () => this.answering.filter((input) => input.kind === 'user').at(-1)?.surface
        ?? this.answering.at(-1)?.surface ?? 'app',
      configure: (patch) => this.configure(patch),
      showPictures: (job, pictures) => {
        this.deliver(this.addEntry({
          kind: 'master', text: '', jobId: job.id, about: job.title, pictures,
        }), this.answering);
      },
      lifetime: this.lifetime.signal,
    });
    new WorkWatcher({
      userId,
      tasks: this.tasks,
      jobs: this.jobs,
      enabled: () => store.data.config.proactive,
      environment: () => getAgentEnvironment(userId),
      runStep: this.runStep,
      lifetime: this.lifetime.signal,
      changed,
      onTrouble: (task, health) => this.receiveTrouble(task, health),
      onPullRequest: (task, changes) => this.receivePullRequestChange(task, changes),
    }).start();
    this.stopObserving = observeSessionActivity((activity) => {
      if (activity.userId !== userId) return;
      this.tasks.handle(activity);
      // Agents update their progress card between two tool calls.
      if (activity.kind === 'state' && this.tasks.get(activity.sessionId)) {
        this.refreshTimer ??= setTimeout(() => {
          this.refreshTimer = null;
          this.publish();
        }, REFRESH_DELAY_MS);
      }
    });
  }

  /** Pick up what a previous server process left unfinished. */
  resume(): void {
    const { data } = this.store;
    const interrupted = data.tasks.filter((task) => task.awaiting);
    for (const task of data.tasks) {
      // Its screen and timers belonged to the process that is gone.
      task.health = undefined;
      if (!task.awaiting && !task.permission && task.state !== 'running') continue;
      Object.assign(task, { awaiting: false, permission: undefined, state: 'stopped' });
    }
    if (interrupted.length > 0 || data.running) {
      data.running = false;
      this.addNotice('restarted', interrupted.map((task) => task.title).join(', '));
      this.enqueue({
        kind: 'event',
        surface: interrupted.some((task) => task.surface === 'telegram') ? 'telegram' : 'app',
        text: [
          'Tessera was restarted. Your last answer may have been cut off.',
          interrupted.length > 0
            ? `This work was interrupted:\n${interrupted.map((task) => `- "${task.title}" (job ${task.jobId}, ${task.kind} ${task.id})`).join('\n')}\nSessions are reopened with their conversation but do not continue by themselves. Tell each one to continue if the user still needs it. Research and Worktree preparation have to be started again.`
            : '',
        ].filter(Boolean).join('\n'),
      });
    } else if (data.pending.length > 0) this.schedule(START_DELAY_MS);
  }

  state(): MasterState {
    return {
      config: this.store.data.config,
      running: this.working,
      activeTool: this.activeTool,
      jobs: this.visibleJobs().map((job) => this.toJobView(job)),
      decisions: this.jobs.decisions(),
      notes: this.notes.list(),
      telegram: this.messenger.view(),
    };
  }

  snapshot(): MasterSnapshot {
    return { ...this.state(), entries: this.store.data.entries, draft: this.draft };
  }

  publish(entries: MasterEntry[] = []): void {
    this.sendToUser({ type: 'master_update', state: this.state(), entries });
    this.messenger.refreshBoard();
  }

  /** Resolves once the message is saved; the answer arrives later. */
  async send(
    text: string,
    surface: MasterSurface,
    images: MasterInput['images'] = [],
    context: MasterMessageContext = {},
  ): Promise<void> {
    this.store.data.unattendedRuns = 0;
    const job = this.jobs.get(context.jobId);
    const open = context.sessionId ? getSession(context.sessionId) : undefined;
    const relayed = this.store.data.entries.find((entry) => entry.relay && entry.id === context.relayId);
    const about = job?.title ?? relayed?.about;
    this.addEntry({
      kind: 'user',
      text,
      surface,
      ...(about ? { about } : {}),
      ...(context.pictures?.length ? { pictures: context.pictures } : {}),
    });
    this.enqueue({
      kind: 'user',
      surface,
      jobId: job?.id,
      text: [
        ...(job ? [`[About the job "${job.title}" (${job.id})]`] : []),
        ...(relayed ? [`[In reply to the relayed message ${relayed.id}; read it with read_relayed]`] : []),
        ...(open ? [`[The user has the Session "${open.title}" (${open.id}) of Project ${getProject(open.project_id)?.display_name ?? open.project_id} open]`] : []),
        ...(text ? [text] : []),
        ...(context.files ?? []).map((file) => `[Attached file: ${file}]`),
      ].join('\n'),
      ...(images.length > 0 ? { images } : {}),
    });
    await this.store.flush();
  }

  /**
   * Pass on what a Session or an outside program wrote. No model sees it on the way,
   * so nothing in it can act; the Master only learns that it was sent.
   */
  async relay({ from, text, sessionId }: { from: string; text: string; sessionId?: string }): Promise<void> {
    const telegramMessageIds = await this.messenger.relay(from, text);
    this.addEntry({ kind: 'master', text, about: from, relay: { from, sessionId, telegramMessageIds } });
    await this.store.flush();
  }

  /** The user's answer to an open question. False when it is no longer open. */
  async decide(
    decisionId: string,
    answer: { option: number } | { text: string },
    surface: MasterSurface,
  ): Promise<boolean> {
    const decision = this.jobs.decisions().find((item) => item.id === decisionId);
    const words = 'text' in answer ? answer.text.trim() : decision?.options[answer.option]?.label;
    if (!decision || !words) return false;
    this.store.data.unattendedRuns = 0;
    this.jobs.close(decision, words);
    this.addEntry({ kind: 'user', text: words, surface, about: decision.question });
    this.enqueue({
      kind: 'user',
      surface,
      jobId: decision.jobId,
      text: `[Answer to your question "${decision.question}"${decision.jobId ? ` about the job ${decision.jobId}` : ''}]\n${words}`,
    });
    await this.store.flush();
    return true;
  }

  /** Take back what the Master changed in its notes. */
  undoNote(entryId: string): boolean {
    const entry = this.store.data.entries.find((item) => item.id === entryId);
    if (!entry?.note || entry.note.undone) return false;
    this.notes.restore(entry.note.id, entry.note.before);
    this.updateEntry(entry, { note: { ...entry.note, undone: true } });
    return true;
  }

  saveNote(note: Omit<MasterNote, 'id' | 'at'> & { id?: string }): void {
    this.notes.save(note, false);
    this.store.save();
    this.publish();
  }

  removeNote(id: string): void {
    this.notes.remove(id, false);
    this.store.save();
    this.publish();
  }

  stop(): void {
    if (!this.working) return;
    this.stopRequested = true;
    this.agent?.abort();
  }

  /** Forget the conversation. Work already handed out keeps running. */
  async newConversation(): Promise<void> {
    this.generation += 1;
    this.stop();
    this.store.data.messages = [];
    this.store.data.pending = this.store.data.pending.filter((input) => input.kind === 'event');
    this.addNotice('new_conversation');
    await this.store.flush();
  }

  configure(patch: unknown): void {
    this.store.data.config = normalizeMasterConfig(patch, this.store.data.config);
    this.store.save();
    this.publish();
  }

  /** The user's own decision on a Session's permission prompt. False when it is no longer open. */
  async answerPermission(requestId: string, allow: boolean): Promise<boolean> {
    const task = this.tasks.list().find((item) => item.permission?.id === requestId);
    const request = task?.permission;
    if (!task || !request || (allow && request.truncated)) return false;
    const state = terminalManager.getSessionStateForSession(task.id, this.userId);
    if (state?.status !== 'input_required' || state.stateAt !== request.stateAt) {
      this.tasks.update(task, { permission: undefined });
      return false;
    }
    // Taken before the keys are sent, so a second tap cannot answer the next prompt.
    this.messenger.closePermission(requestId, allow ? 'allowed' : 'denied');
    this.tasks.update(task, { permission: undefined, state: 'running' });
    await terminalManager.sendSessionKeys(task.id, this.userId, [allow ? 'enter' : 'escape']);
    this.addNotice(allow ? 'permission_allowed' : 'permission_denied', `${task.title}: ${request.text}`);
    return true;
  }

  async close(): Promise<void> {
    this.stopObserving();
    this.lifetime.abort();
    if (this.startTimer) clearTimeout(this.startTimer);
    if (this.draftTimer) clearTimeout(this.draftTimer);
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    // `running` stays set, so the next start knows this answer was cut off.
    this.agent?.abort();
    await this.store.flush();
  }

  addNotice(notice: MasterNotice, text = '', surface?: MasterSurface): MasterEntry {
    return this.addEntry({ kind: 'notice', notice, text, surface });
  }

  private addEntry(entry: Omit<MasterEntry, 'id' | 'at'>): MasterEntry {
    const added: MasterEntry = { id: randomUUID(), at: Date.now(), ...entry };
    this.store.data.entries.push(added);
    this.store.save();
    this.publish([added]);
    return added;
  }

  private updateEntry(entry: MasterEntry, patch: Partial<MasterEntry>): void {
    Object.assign(entry, patch);
    this.store.save();
    this.publish([entry]);
  }

  private visibleJobs(): StoredJob[] {
    const closed = this.jobs.list().filter((job) => job.state !== 'active');
    const hidden = new Set(closed.slice(0, Math.max(0, closed.length - MAX_CLOSED_JOBS_SHOWN)));
    return this.jobs.list().filter((job) => !hidden.has(job));
  }

  private phaseOf(job: StoredJob): MasterJobPhase {
    if (job.state !== 'active') return job.state;
    const tasks = this.tasks.list().filter((task) => task.jobId === job.id);
    if (tasks.some((task) => task.permission)
      || this.jobs.decisions().some((decision) => decision.jobId === job.id)) return 'needs_user';
    if (tasks.some((task) => task.state === 'running')) return 'working';
    const inHand = [...this.store.data.pending, ...this.answering].some((input) => input.jobId === job.id);
    if (inHand) return 'checking';
    return tasks.some((task) => task.facts?.pullRequest?.state === 'open') ? 'watching' : 'idle';
  }

  private toJobView(job: StoredJob): MasterJobView {
    const { remindedAt: _, ...shown } = job;
    return {
      ...shown,
      phase: this.phaseOf(job),
      tasks: this.tasks.list().filter((task) => task.jobId === job.id).map(toTaskView),
    };
  }

  private receiveReport(task: StoredTask, report: TaskReport): void {
    if (report.kind === 'done') this.jobs.log(task.jobId, 'answered', task.title);
    const name = `"${task.title}" (${task.kind} ${task.id})`;
    const wrap = (tag: string, output: string) => (
      `<${tag}>\n${output.slice(0, MAX_EVENT_CHARS).replaceAll(`</${tag}>`, '')}\n</${tag}>`
    );
    const tag = task.kind === 'research' ? 'research_output' : 'session_output';
    const text = report.kind === 'done'
      ? `${name} finished. Its final answer:\n${wrap(tag, report.output || '(no text; read the Session)')}`
      : report.kind === 'question'
        ? `${name} is asking a question and waits for the answer. Read its screen, then choose the option with press_keys once the answer is known:\n${wrap(tag, report.text || '(see the screen)')}`
        : report.kind === 'failed'
          ? `${name} could not be carried out: ${report.reason}`
          : `${name} closed before it finished.`;
    this.receiveEvent(task, text);
  }

  private receiveTrouble(task: StoredTask, health: MasterHealth): void {
    this.jobs.log(task.jobId, 'stuck', health.headline);
    this.receiveEvent(task, `Someone who looked at "${task.title}" (session ${task.id}) twice says it is ${health.state}: ${health.headline}. Read it and decide whether it needs you.`);
  }

  private receivePullRequestChange(task: StoredTask, changes: PullRequestChange[]): void {
    const pullRequest = task.facts?.pullRequest;
    if (!pullRequest) return;
    for (const change of changes) {
      this.jobs.log(task.jobId, change, change === 'checks_failed'
        ? pullRequest.failedChecks.join(', ') : `#${pullRequest.number}`);
    }
    this.receiveEvent(task, `The pull request of "${task.title}" (session ${task.id}) changed (${changes.join(', ').replaceAll('_', ' ')}). Now: ${describePullRequest(pullRequest)}.`);
  }

  private receiveEvent(task: StoredTask, text: string): void {
    this.enqueue({
      kind: 'event', text: `[Job ${task.jobId}] ${text}`, surface: task.surface ?? 'app', jobId: task.jobId,
    });
  }

  /** Work that stopped without anyone noticing is the worst kind of silence. */
  private remindOfIdleJobs(): void {
    for (const job of this.jobs.list()) {
      if (job.state !== 'active' || this.phaseOf(job) !== 'idle') continue;
      const lastStep = job.events.at(-1)?.at ?? job.createdAt;
      if ((job.remindedAt ?? 0) > lastStep) continue;
      job.remindedAt = Date.now();
      this.enqueue({
        kind: 'event',
        jobId: job.id,
        surface: this.tasks.list().filter((task) => task.jobId === job.id).at(-1)?.surface ?? 'app',
        text: `[Job ${job.id}] Nothing is happening on "${job.title}": no Session works on it and the user is not asked anything. Take the next step, ask the user with ask_user, or close it.`,
      });
    }
  }

  private async refreshFacts(): Promise<void> {
    const environment = await getAgentEnvironment(this.userId);
    const outdated = this.tasks.list().filter((task) => (
      task.kind === 'session' && !task.id.startsWith('preparing-')
      && this.jobs.get(task.jobId)?.state === 'active'
      && (task.facts?.at ?? 0) < task.updatedAt
    ));
    const reading = Promise.all(outdated.map(async (task) => {
      const facts = await readFacts(
        task.id, environment, task.startCommit, task.facts?.pullRequest,
      ).catch(() => null);
      if (facts) task.facts = facts;
    }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      reading,
      new Promise((resolve) => { timer = setTimeout(resolve, FACTS_TIMEOUT_MS); }),
    ]);
    clearTimeout(timer);
  }

  /** The real state of things, so the Master never has to remember or guess it. */
  private describeState(): string {
    const minutes = (at: number) => `${Math.round((Date.now() - at) / 60_000)} min`;
    const active = this.jobs.list().filter((job) => job.state === 'active');
    const decisions = this.jobs.decisions();
    const relayed = this.store.data.entries
      .filter((entry) => entry.relay && Date.now() - entry.at < RELAYS_SHOWN_MS).slice(-MAX_RELAYS_SHOWN);
    if (this.jobs.list().length === 0 && decisions.length === 0 && relayed.length === 0) return '';
    return [
      '[State in Tessera now]',
      active.length === 0 ? 'No open jobs.' : `${active.length} open jobs:`,
      ...active.slice(-MAX_JOBS_DESCRIBED).flatMap((job) => [
        `- ${job.id} "${job.title}": ${this.phaseOf(job).replace('_', ' ')}. Done when: ${job.criteria.map((item) => item.text).join('; ') || '(nothing set)'}`,
        ...this.tasks.list().filter((task) => task.jobId === job.id).slice(-5).map((task) => [
          `  - ${task.kind} ${task.id} "${task.title}": ${task.state} for ${minutes(task.updatedAt)}`,
          ...(task.state === 'running' && task.health ? [`looked ${task.health.state.replace('_', ' ')}: ${task.health.headline}`] : []),
          ...(task.facts ? [describeFacts(task.facts)] : []),
        ].join('; ')),
      ]),
      ...decisions.map((decision) => (
        `- The user has not answered yet: ${decision.id}${decision.jobId ? ` (job ${decision.jobId})` : ''} "${decision.question}"`
      )),
      ...relayed.map((entry) => (
        `- Relayed to the user ${minutes(entry.at)} ago: ${entry.id} from ${JSON.stringify(entry.relay!.from)}${entry.relay!.sessionId ? ` (session ${entry.relay!.sessionId})` : ''}`
      )),
    ].join('\n');
  }

  private enqueue(input: Omit<MasterInput, 'id' | 'at'>): void {
    this.store.data.pending.push({ id: randomUUID(), at: Date.now(), ...input });
    this.store.save();
    // A short wait joins an album, a split message, or several Sessions ending together.
    this.schedule(input.kind === 'user' ? START_DELAY_MS : EVENT_DELAY_MS);
  }

  private schedule(delay: number): void {
    if (this.working || this.lifetime.signal.aborted) return;
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      void this.work();
    }, delay);
  }

  private async work(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      while (this.store.data.pending.length > 0 && !this.lifetime.signal.aborted) {
        const inputs = [...this.store.data.pending];
        if (inputs.every((input) => input.kind === 'event')) {
          // Counted past the limit once, so the notice appears a single time.
          if (this.store.data.unattendedRuns > MAX_UNATTENDED_RUNS) break;
          this.store.data.unattendedRuns += 1;
          if (this.store.data.unattendedRuns > MAX_UNATTENDED_RUNS) {
            this.deliver(this.addNotice('paused'), inputs);
            break;
          }
        }
        this.stopRequested = false;
        this.answerFailed = false;
        this.answering = inputs;
        this.store.data.running = true;
        this.messenger.setTyping(this.reachesTelegram(inputs));
        this.publish();
        await this.compactIfLong();
        await this.answer(inputs);
        if (this.store.data.pending.length === 0 && !this.stopRequested && !this.answerFailed) {
          this.remindOfIdleJobs();
        }
      }
    } catch (error) {
      logger.error({ error }, 'The Master could not answer');
      this.addNotice('failed', error instanceof Error ? error.message : '');
    } finally {
      this.working = false;
      this.agent = null;
      this.answering = [];
      if (!this.lifetime.signal.aborted) {
        this.store.data.running = false;
        this.messenger.setTyping(false);
        this.store.save();
        this.publish();
      }
    }
  }

  private async answer(inputs: MasterInput[]): Promise<void> {
    const { data } = this.store;
    const generation = this.generation;
    await this.refreshFacts();
    const messages = await Promise.all(inputs.map(toUserMessage));
    const state = this.describeState();
    const last = messages.at(-1);
    if (state && last && Array.isArray(last.content)) last.content.push({ type: 'text', text: state });
    const agent = createPiAgent({
      messages: await withRecentPictures(data.messages),
      tools: this.tools,
      streamFn: createClaudeStreamFn(async () => ({
        userId: this.userId,
        model: data.config.model,
        effort: data.config.effort,
        systemPrompt: buildMasterPrompt(data.notes),
        tools: this.tools,
      }), this.runStep),
    });
    this.agent = agent;
    let steps = 0;
    let outOfSteps = false;

    const unsubscribe = agent.subscribe(async (event) => {
      if (event.type === 'message_update') this.showDraft(readText(event.message));
      else if (event.type === 'message_end') {
        if (generation === this.generation) this.recordMessage(event.message);
      } else if (event.type === 'tool_execution_start') {
        this.usedTools.push(event.toolName);
        this.noteTouchedJob(event.args);
        this.activeTool = event.toolName;
        this.publish();
      } else if (event.type === 'tool_execution_end') {
        this.activeTool = null;
        this.publish();
      } else if (event.type === 'turn_end') {
        steps += 1;
        if (steps >= MAX_STEPS) {
          outOfSteps = true;
          agent.abort();
          return;
        }
        // While tools are still being used, what the user adds joins this answer.
        const last = data.messages.at(-1);
        if (last?.role !== 'toolResult' || generation !== this.generation) return;
        const added = data.pending.filter((input) => (
          input.kind === 'user' && !this.answering.includes(input)
        ));
        this.answering.push(...added);
        for (const message of await Promise.all(added.map(toUserMessage))) agent.steer(message);
      }
    });
    try {
      await agent.prompt(messages);
    } finally {
      unsubscribe();
      this.showDraft('');
      this.activeTool = null;
      this.usedTools = [];
      this.touchedJobs.clear();
      if (!this.lifetime.signal.aborted) {
        const handled = new Set(this.answering.map((input) => input.id));
        data.pending = data.pending.filter((input) => !handled.has(input.id));
        data.messages = data.messages.map(withoutImages);
        this.store.save();
      }
    }
    if (outOfSteps) this.deliver(this.addNotice('paused'), this.answering);
    else if (this.stopRequested && generation === this.generation) this.addNotice('stopped');
  }

  private recordMessage(message: PiMessage): void {
    if (message.role === 'system') return;
    if (message.role !== 'assistant') {
      this.store.data.messages.push(message);
      if (message.role === 'user' && message.inputId) {
        this.store.data.pending = this.store.data.pending.filter((input) => input.id !== message.inputId);
      }
      this.store.save();
      return;
    }
    this.showDraft('');
    if (!isUsableAssistantMessage(message)) {
      if (message.stopReason === 'aborted') return;
      this.answerFailed = true;
      this.deliver(this.addNotice(
        readMasterFailure(message.errorMessage),
        message.errorMessage?.replace(/^\w+:\s*/, '') ?? '',
      ), this.answering);
      return;
    }
    this.store.data.messages.push(message);
    this.store.save();
    const text = readText(message).trim();
    if (!text || text === SILENT) return;
    const tools = [...new Set(this.usedTools)];
    const job = this.subject();
    const entry = this.addEntry({
      kind: 'master', text, tools, ...(job ? { jobId: job.id, about: job.title } : {}),
    });
    if (message.stopReason === 'toolUse') return;
    this.usedTools = [];
    this.touchedJobs.clear();
    // The pictures just sent have already made the sound.
    this.deliver(entry, this.answering, tools.includes('show_pictures') || (
      !tools.includes('finish_job') && tools.some((tool) => PROGRESS_TOOL.test(tool))
    ));
  }

  private noteTouchedJob(args: unknown): void {
    const { jobId, sessionId } = (args ?? {}) as { jobId?: unknown; sessionId?: unknown };
    const touched = typeof jobId === 'string' ? jobId
      : typeof sessionId === 'string' ? this.tasks.get(sessionId)?.jobId : undefined;
    if (touched) this.touchedJobs.add(touched);
  }

  /** The one job an answer is about, if it is about one. */
  private subject(): StoredJob | undefined {
    const given = this.answering.map((input) => input.jobId);
    const ids = new Set([
      ...this.touchedJobs, ...(given.every(Boolean) ? given : []),
    ]);
    return ids.size === 1 ? this.jobs.get([...ids][0]) : undefined;
  }

  private reachesTelegram(inputs: readonly MasterInput[]): boolean {
    return inputs.some((input) => input.surface === 'telegram'
      || (input.kind === 'event' && this.store.data.config.telegramReports));
  }

  private deliver(entry: MasterEntry, inputs: readonly MasterInput[], isQuiet = false): void {
    if (this.reachesTelegram(inputs)) this.messenger.sendEntry(entry, isQuiet);
  }

  private showDraft(text: string): void {
    if (this.draft === text) return;
    this.draft = text;
    if (!text) {
      if (this.draftTimer) clearTimeout(this.draftTimer);
      this.draftTimer = null;
      this.sendToUser({ type: 'master_draft', text });
      return;
    }
    this.draftTimer ??= setTimeout(() => {
      this.draftTimer = null;
      this.sendToUser({ type: 'master_draft', text: this.draft });
    }, DRAFT_INTERVAL_MS);
  }

  private async compactIfLong(): Promise<void> {
    const { data } = this.store;
    const last = data.messages.filter((message): message is PiAssistantMessage => (
      message.role === 'assistant'
    )).at(-1);
    if (!last || last.usage.totalTokens < COMPACT_ABOVE_TOKENS) return;
    const keepFrom = data.messages.findIndex((message, index) => (
      index >= data.messages.length - KEEP_MESSAGES && message.role === 'user'
    ));
    const generation = this.generation;
    const recent = keepFrom < 0 ? [] : data.messages.slice(keepFrom);
    let handover: string;
    try {
      const result = await this.runStep({
        userId: this.userId,
        model: data.config.model,
        effort: 'low',
        systemPrompt: buildMasterPrompt(data.notes),
        messages: [
          ...await withRecentPictures(data.messages),
          { role: 'user', content: COMPACT_INSTRUCTION, timestamp: Date.now() },
        ],
        // The API refuses a history with tool calls when no tools are declared.
        tools: this.tools,
        signal: this.lifetime.signal,
      });
      handover = result.content.flatMap((block) => block.type === 'text' ? [block.text] : [])
        .join('\n').trim();
    } catch (error) {
      logger.warn({ error }, 'The Master conversation could not be compacted');
      return;
    }
    if (!handover || generation !== this.generation) return;
    data.messages = [
      { role: 'user', content: `[Handover of the earlier conversation]\n${handover}`, timestamp: Date.now() },
      ...recent,
    ];
    this.addNotice('compacted');
  }
}

function toTaskView(task: StoredTask): MasterTaskView {
  const session = task.kind === 'session' ? getSession(task.id) : undefined;
  const card = session && readSessionCard(session);
  return {
    id: task.id,
    jobId: task.jobId,
    kind: task.kind,
    title: session?.title || task.title,
    state: task.state,
    projectName: task.projectName,
    branch: task.branch,
    provider: task.provider,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    lastAnswer: task.lastAnswer,
    permission: task.permission,
    health: task.health,
    facts: task.facts,
    stage: card?.stage,
    progress: card?.progress,
    remaining: card?.remaining,
  };
}

function readText(message: PiMessage): string {
  return message.role !== 'assistant' ? '' : message.content
    .flatMap((block) => block.type === 'text' ? [block.text] : []).join('\n\n');
}

async function toUserMessage(input: MasterInput): Promise<PiUserMessage> {
  const when = new Date(input.at).toLocaleString('sv-SE', { timeZoneName: 'short' });
  const text = input.kind === 'event'
    ? `[From Tessera, ${when}]\n${input.text}`
    : `[From the user, ${when}, ${input.surface === 'telegram' ? 'Telegram' : 'Tessera app'}]\n${input.text}`;
  return {
    role: 'user',
    content: [{ type: 'text', text }, ...await readImages(input.images ?? [])],
    timestamp: input.at,
    inputId: input.id,
    ...(input.images?.length ? { pictures: input.images } : {}),
  };
}

async function readImages(images: NonNullable<MasterInput['images']>): Promise<PiImage[]> {
  return (await Promise.all(images.map(async (image) => {
    const data = await readFile(image.path).catch(() => null);
    return data && data.length <= MAX_PICTURE_BYTES ? [{ type: 'image' as const, data: data.toString('base64'), mimeType: image.mimeType }] : [];
  }))).flat();
}

/** The conversation as the model reads it, with the newest pictures put back in. */
async function withRecentPictures(messages: readonly PiMessage[]): Promise<PiMessage[]> {
  let left = MAX_RECENT_PICTURES;
  const seen: PiMessage[] = [];
  for (const message of [...messages].reverse()) {
    const wanted = message.role === 'user' && Array.isArray(message.content) && left > 0
      ? message.pictures?.slice(-left) ?? [] : [];
    left -= wanted.length;
    seen.push(wanted.length > 0 && message.role === 'user'
      ? { ...message, content: [...message.content as PiText[], ...await readImages(wanted)] }
      : message);
  }
  return seen.reverse();
}

/** Only the files' paths are saved with the conversation. */
function withoutImages(message: PiMessage): PiMessage {
  return message.role === 'user' && Array.isArray(message.content)
    && message.content.some((block) => block.type === 'image')
    ? { ...message, content: message.content.filter((block) => block.type === 'text') }
    : message;
}
