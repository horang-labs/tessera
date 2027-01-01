import { randomUUID } from 'node:crypto';
import {
  ControlOperationError,
  type ControlCallerContext,
  type ControlService,
} from '@/lib/control/service';
import { listWorktreeBaseRefs } from '@/lib/worktrees/base-refs';
import { createGitRunner } from '@/lib/worktrees/git-runner';
import { getProject } from '@/lib/db/projects';
import { terminalManager } from '@/lib/terminal/shared-terminal-manager';
import { isTerminalNamedKey } from '@/lib/terminal/session-control-input';
import { runClaudeStep } from './claude-step';
import { describeFacts, readChanges, readHeadCommit } from './facts';
import type { JobBook } from './jobs';
import type { NoteBook } from './notes';
import type { PiTool } from './pi';
import { keepPicture, readAgentPicture } from './pictures';
import { buildSessionInstructions, RESEARCH_PROMPT } from './prompt';
import { normalizeMasterConfig, type MasterStore, type StoredJob, type StoredTask } from './store';
import { isPermissionPrompt, type TaskTracker } from './tasks';
import { MASTER_EFFORTS, MASTER_MODELS, type MasterConfig, type MasterPicture, type MasterSurface } from './types';

const MAX_RESULT_CHARS = 12_000;
const RESEARCH_TIMEOUT_MS = 10 * 60_000;
// A resumed TUI drops text pasted before its input box is drawn.
const RESUME_SETTLE_MS = 6_000;
const RESUME_ATTEMPTS = 15;
const RESUME_RETRY_MS = 2_000;
const KEY_INTERVAL_MS = 150;
const START_SIGNAL_MS = 20_000;
const MAX_PICTURES = 4;

export interface MasterToolContext {
  userId: string;
  control: ControlService;
  callerContext(): Promise<ControlCallerContext>;
  store: MasterStore;
  tasks: TaskTracker;
  jobs: JobBook;
  notes: NoteBook;
  /** Where the request being answered came from; results go back there. */
  surface(): MasterSurface;
  configure(patch: Partial<MasterConfig>): void;
  showPictures(job: StoredJob, pictures: MasterPicture[]): void;
  /** Aborted when the server stops. */
  lifetime: AbortSignal;
}

type Params = Record<string, unknown>;

function text(params: Params, name: string): string {
  const value = params[name];
  return typeof value === 'string' ? value.trim() : '';
}

function required(params: Params, name: string): string {
  const value = text(params, name);
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function list(params: Params, name: string): unknown[] {
  return Array.isArray(params[name]) ? params[name] : [];
}

function record(value: unknown): Params {
  return value && typeof value === 'object' ? value as Params : {};
}

const string = (description: string) => ({ type: 'string', description });
const DONE_WHEN = {
  type: 'array',
  items: { type: 'string' },
  description: 'One to five short conditions in the user\'s language, each of which can be seen or tested at the end.',
};
const JOB_ID = string('The job this belongs to.');
const SESSION_OPTIONS = {
  jobId: JOB_ID,
  title: string('Short title the user will recognise, in their language.'),
  instructions: string('Complete instructions for the Session.'),
  provider: {
    type: 'string',
    enum: ['claude-code', 'codex', 'opencode'],
    description: 'Agent to use. claude-code unless the user asked for another.',
  },
  model: string('Only when the user named a model for this work.'),
  effort: string('Only when the user named an effort for this work.'),
};

function readSessionOptions(params: Params) {
  return {
    title: required(params, 'title').slice(0, 100),
    initialPrompt: required(params, 'instructions'),
    provider: text(params, 'provider') || 'claude-code',
    model: text(params, 'model') || undefined,
    reasoningEffort: text(params, 'effort') || undefined,
  };
}

function describeError(error: unknown): string {
  return error instanceof ControlOperationError
    ? `${error.code}: ${error.message}`
    : error instanceof Error ? error.message : String(error);
}

export function createMasterTools(context: MasterToolContext): PiTool[] {
  const { control, tasks, jobs, notes, store, userId } = context;

  const define = (
    name: string,
    description: string,
    properties: Record<string, unknown>,
    requiredNames: string[],
    run: (params: Params) => Promise<unknown>,
  ): PiTool => ({
    name,
    label: name,
    description,
    parameters: { type: 'object', properties, required: requiredNames, additionalProperties: false },
    async execute(_id, params) {
      try {
        const result = await run(params);
        const output = typeof result === 'string' ? result : JSON.stringify(result);
        return {
          content: [{
            type: 'text',
            text: output.length > MAX_RESULT_CHARS
              ? `${output.slice(0, MAX_RESULT_CHARS)}\n[cut: ${output.length - MAX_RESULT_CHARS} more characters]`
              : output,
          }],
          details: null,
        };
      } catch (error) {
        return { content: [{ type: 'text', text: describeError(error) }], details: null, isError: true };
      }
    },
  });

  const readDoneWhen = (params: Params) => list(params, 'doneWhen')
    .flatMap((item) => typeof item === 'string' && item.trim() ? [{ text: item.trim() }] : []);

  const describeJob = (job: StoredJob) => ({
    jobId: job.id,
    title: job.title,
    goal: job.goal,
    state: job.state,
    doneWhen: job.criteria.map((item) => item.text),
    next: job.next,
    outcome: job.outcome,
    sessions: tasks.list().filter((task) => task.jobId === job.id).map(describeTask),
  });

  const describeTask = (task: StoredTask) => ({
    id: task.id,
    kind: task.kind,
    title: task.title,
    state: task.state,
    project: task.projectName,
    branch: task.branch,
    provider: task.provider,
    lastAnswer: task.lastAnswer,
    lookedLike: task.health?.headline,
    changes: task.facts && describeFacts(task.facts),
    ...(task.permission ? { waitingForUserPermission: task.permission.text } : {}),
  });

  const launch = async (
    worktreeId: string,
    options: ReturnType<typeof readSessionOptions>,
    details: Pick<StoredTask, 'jobId'> & Partial<StoredTask>,
    projectId: string,
  ): Promise<StoredTask> => {
    const caller = await context.callerContext();
    const { session } = await control.launchSession({
      worktreeId,
      ...options,
      initialPrompt: buildSessionInstructions(
        options.initialPrompt, jobs.get(details.jobId)?.criteria ?? [], notes.rulesFor(projectId),
      ),
    }, caller);
    const task = tasks.add({
      kind: 'session',
      title: options.title,
      provider: options.provider,
      model: options.model,
      surface: context.surface(),
      ...details,
      id: session.sessionId,
    });
    jobs.log(task.jobId, 'started', task.title);
    void readHeadCommit(task.id, caller.agentEnvironment).then((commit) => { task.startCommit = commit; });
    // An agent that stops before its first step, such as to ask whether the
    // folder is trusted, sends no signal at all.
    setTimeout(() => {
      if (context.lifetime.aborted || !task.awaiting || task.state !== 'running') return;
      if (terminalManager.getSessionStateForSession(task.id, userId)) return;
      tasks.ask(task, 'It has not started working. Its screen probably shows a prompt that has to be answered first; read it with read_session.');
    }, START_SIGNAL_MS).unref();
    return task;
  };

  const assertNoPermissionPrompt = (sessionId: string) => {
    const task = tasks.get(sessionId);
    const state = terminalManager.getSessionStateForSession(sessionId, userId);
    if (task ? task.permission : (
      state?.status === 'input_required' && isPermissionPrompt(state.hookEvent, state.preview)
    )) {
      throw new Error('This Session is waiting for a permission only the user can give. They have been shown the request.');
    }
  };

  /** A Session closed since its last answer is resumed with its conversation. */
  const resumeAndPrompt = async (sessionId: string, message: string) => {
    const caller = await context.callerContext();
    await control.startSession({ sessionId }, caller);
    for (let attempt = 1; ; attempt += 1) {
      await pause(attempt === 1 ? RESUME_SETTLE_MS : RESUME_RETRY_MS);
      try {
        await control.promptSession({ sessionId, text: message }, caller);
        return;
      } catch (error) {
        const booting = error instanceof ControlOperationError
          && (error.code === 'INPUT_NOT_ACCEPTED' || error.code === 'SESSION_RUNTIME_NOT_RUNNING');
        if (!booting || attempt >= RESUME_ATTEMPTS) throw error;
      }
    }
  };

  return [
    define('list_projects', 'List the Projects (repositories) in Tessera.', {}, [], async () => {
      const { projects } = await control.listProjects(await context.callerContext());
      return projects.filter((project) => project.visible).map((project) => ({
        projectId: project.id, name: project.displayName, path: project.path,
      }));
    }),

    define(
      'show_project',
      'List a Project\'s Worktrees with their Sessions, and the branches a new Worktree can start from.',
      { projectId: string('From list_projects.') },
      ['projectId'],
      async (params) => {
        const projectId = required(params, 'projectId');
        const caller = await context.callerContext();
        const { worktrees } = await control.listWorktrees({ kind: 'project', projectId }, caller);
        const project = getProject(projectId);
        const refs = project
          ? await listWorktreeBaseRefs(
              project.decoded_path, createGitRunner(caller.agentEnvironment),
            ).catch(() => [])
          : [];
        return {
          currentBranch: refs.find((ref) => ref.current)?.name ?? null,
          startPoints: refs.slice(0, 40).map((ref) => ref.name),
          worktrees: worktrees.slice(0, 40).map((worktree) => ({
            worktreeId: worktree.worktreeId,
            title: worktree.title,
            branch: worktree.branch,
            sessions: worktree.sessions.slice(0, 5),
          })),
        };
      },
    ),

    define(
      'find_sessions',
      'Search all Sessions, newest first, by words in the title, Project, Worktree or branch. An empty query lists the most recent ones.',
      {
        query: string('Words that must all appear.'),
        includeArchived: { type: 'boolean' },
      },
      [],
      async (params) => {
        const { sessions, total } = await control.searchSessions({
          query: text(params, 'query'), includeArchived: params.includeArchived === true, limit: 20,
        }, await context.callerContext());
        return {
          total,
          sessions: sessions.map((session) => ({
            sessionId: session.sessionId,
            title: session.title,
            project: session.projectName,
            worktreeId: session.worktreeId,
            branch: session.branch,
            provider: session.provider,
            archived: session.archived,
            updatedAt: session.updatedAt,
            state: terminalManager.getSessionStateForSession(session.sessionId, userId)?.status ?? 'closed',
          })),
        };
      },
    ),

    define(
      'list_jobs',
      'Show jobs with their Sessions and how far each is. Open ones unless asked for all.',
      { includeClosed: { type: 'boolean' } },
      [],
      async (params) => jobs.list()
        .filter((job) => params.includeClosed === true || job.state === 'active')
        .slice(-20).map(describeJob),
    ),

    define(
      'open_job',
      'Open a job for an outcome the user wants. Call it together with the tool that hands out the first work.',
      {
        jobId: string('Short ID you choose, lowercase with dashes, for example login-timeout.'),
        title: string('Short title the user will recognise, in their language.'),
        goal: string('What the user wants and why, in one or two sentences in their language.'),
        doneWhen: DONE_WHEN,
      },
      ['jobId', 'title', 'goal', 'doneWhen'],
      async (params) => {
        const job = jobs.open({
          id: required(params, 'jobId').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40),
          title: required(params, 'title').slice(0, 100),
          goal: required(params, 'goal'),
          criteria: readDoneWhen(params),
        });
        return `Opened ${job.id}.`;
      },
    ),

    define(
      'update_job',
      'Change an open job. Only the given fields change.',
      {
        jobId: JOB_ID,
        title: string('New title.'),
        goal: string('New goal, when the user changed what they want.'),
        doneWhen: DONE_WHEN,
        next: string('What happens next, in a few words in the user\'s language.'),
      },
      ['jobId'],
      async (params) => {
        const job = jobs.require(required(params, 'jobId'));
        const criteria = readDoneWhen(params);
        jobs.reopen(job);
        jobs.update(job, {
          title: text(params, 'title').slice(0, 100) || job.title,
          goal: text(params, 'goal') || job.goal,
          criteria: criteria.length > 0 ? criteria : job.criteria,
          next: text(params, 'next').slice(0, 200) || job.next,
        });
        return 'Updated.';
      },
    ),

    define(
      'finish_job',
      'Close a job whose outcome was reached. Refused while a doneWhen item has no evidence or a Session still works on it.',
      {
        jobId: JOB_ID,
        outcome: string('The result for the user, in one or two sentences in their language.'),
        checks: {
          type: 'array',
          description: 'One for each doneWhen item, in the same order; at least one.',
          items: {
            type: 'object',
            properties: {
              criterion: string('The doneWhen item.'),
              evidence: string('What was actually seen that shows it, short, in the user\'s language.'),
              url: string('Link to it, when there is one.'),
            },
            required: ['criterion', 'evidence'],
            additionalProperties: false,
          },
        },
      },
      ['jobId', 'outcome', 'checks'],
      async (params) => {
        const job = jobs.require(required(params, 'jobId'));
        const working = tasks.list().find((task) => task.jobId === job.id && task.awaiting);
        if (working) throw new Error(`"${working.title}" (${working.id}) is still working on this job.`);
        jobs.finish(job, required(params, 'outcome'), list(params, 'checks').map(record).map((check) => {
          const url = text(check, 'url');
          return {
            text: text(check, 'criterion'),
            evidence: text(check, 'evidence'),
            ...(/^https?:\/\//.test(url) ? { url } : {}),
          };
        }));
        return 'Finished. Tell the user the outcome.';
      },
    ),

    define(
      'drop_job',
      'Close a job the user no longer wants. Its Sessions are stopped and kept.',
      { jobId: JOB_ID, reason: string('Why, in a few words in the user\'s language.') },
      ['jobId', 'reason'],
      async (params) => {
        const job = jobs.require(required(params, 'jobId'));
        const caller = await context.callerContext();
        for (const task of tasks.list().filter((item) => item.jobId === job.id && item.awaiting)) {
          tasks.update(task, { awaiting: false, state: 'stopped', permission: undefined });
          if (task.kind === 'session' && !task.id.startsWith('preparing-')) {
            await control.stopSession(task.id, caller).catch(() => undefined);
          }
        }
        jobs.drop(job, required(params, 'reason'));
        return 'Dropped.';
      },
    ),

    define(
      'ask_user',
      'Put a decision to the user, with buttons. Their answer reaches you as a message.',
      {
        jobId: string('The job it is about, when there is one.'),
        question: string('The question in one sentence, in the user\'s language.'),
        context: string('What they need to know to decide, in one to three plain sentences.'),
        options: {
          type: 'array',
          description: 'Two to four options. Leave out when only free text can answer.',
          items: {
            type: 'object',
            properties: {
              label: string('The choice in a few words; it becomes a button.'),
              detail: string('What follows from it, in a short sentence. Leave out when the label says it all.'),
            },
            required: ['label'],
            additionalProperties: false,
          },
        },
        recommended: { type: 'integer', description: 'Position of the option you would take, counted from 1.' },
        reason: string('Why you recommend it, in a short sentence.'),
      },
      ['question', 'context'],
      async (params) => {
        const jobId = text(params, 'jobId') || undefined;
        if (jobId) jobs.require(jobId);
        const options = list(params, 'options').map(record).slice(0, 4).flatMap((option) => {
          const label = text(option, 'label').slice(0, 80);
          return label ? [{ label, detail: text(option, 'detail') || undefined }] : [];
        });
        const recommended = Number(params.recommended) - 1;
        const decision = jobs.ask({
          jobId,
          question: required(params, 'question'),
          context: text(params, 'context') || undefined,
          options,
          recommended: options[recommended] ? recommended : undefined,
          reason: text(params, 'reason') || undefined,
          surface: context.surface(),
        });
        return `The user sees the question now (${decision.id}).`;
      },
    ),

    define(
      'settle_decision',
      'Close an open question that the user answered in the conversation, or that no longer matters.',
      {
        decisionId: string('From the state Tessera attaches.'),
        answer: string('What the user decided, in a few words. Leave out when the question no longer matters.'),
      },
      ['decisionId'],
      async (params) => {
        const id = required(params, 'decisionId');
        const decision = jobs.decisions().find((item) => item.id === id);
        if (!decision) throw new Error('That question is no longer open.');
        jobs.close(decision, text(params, 'answer') || null);
        return 'Closed.';
      },
    ),

    define(
      'start_work',
      'Create a new Worktree and start a Session in it. Returns at once; preparation continues in the background.',
      {
        projectId: string('From list_projects.'),
        branch: string('New branch name, for example feature/login-timeout.'),
        startPoint: string('Branch to start from: one of show_project startPoints. Prefer the remote default branch such as origin/main unless the user said otherwise.'),
        ...SESSION_OPTIONS,
      },
      ['jobId', 'projectId', 'branch', 'startPoint', 'title', 'instructions'],
      async (params) => {
        const options = readSessionOptions(params);
        const job = jobs.require(required(params, 'jobId'));
        const projectId = required(params, 'projectId');
        const branch = required(params, 'branch');
        const startPoint = required(params, 'startPoint');
        const caller = await context.callerContext();
        const project = await control.showProject(projectId, caller);
        const surface = context.surface();
        const details = { jobId: job.id, projectName: project.displayName, branch, surface };
        jobs.reopen(job);
        jobs.update(job, { projectName: project.displayName });
        const preparing = tasks.add({
          id: `preparing-${randomUUID()}`,
          kind: 'session',
          title: options.title,
          provider: options.provider,
          ...details,
        });
        void (async () => {
          try {
            const worktree = await control.createWorktree({
              selector: { kind: 'project', projectId },
              branch,
              startPoint,
              source: { mode: 'branch-off', baseRef: startPoint },
              title: options.title,
            }, caller);
            // The user may have dropped the task while the Worktree was prepared.
            if (context.lifetime.aborted || !tasks.get(preparing.id)) return;
            await launch(
              worktree.worktreeId, options, { ...details, createdAt: preparing.createdAt }, projectId,
            );
            tasks.remove(preparing.id);
          } catch (error) {
            if (!context.lifetime.aborted) {
              tasks.finish(preparing, { kind: 'failed', reason: describeError(error) });
            }
          }
        })();
        return 'Started. You will be told when it finishes or cannot start.';
      },
    ),

    define(
      'start_session',
      'Start a new Session in an existing Worktree.',
      { worktreeId: string('From show_project or find_sessions.'), ...SESSION_OPTIONS },
      ['jobId', 'worktreeId', 'title', 'instructions'],
      async (params) => {
        const job = jobs.require(required(params, 'jobId'));
        const worktree = await control.showWorktree(
          required(params, 'worktreeId'), await context.callerContext(),
        );
        const project = getProject(worktree.projectId);
        const task = await launch(worktree.worktreeId, readSessionOptions(params), {
          jobId: job.id, projectName: project?.display_name, branch: worktree.branch ?? undefined,
        }, worktree.projectId);
        jobs.reopen(job);
        jobs.update(job, { projectName: project?.display_name ?? job.projectName });
        return describeTask(task);
      },
    ),

    define(
      'send_to_session',
      'Send a message to a Session. You will be told when it has answered.',
      {
        sessionId: string('Exact Session ID.'),
        message: string('What to tell the agent.'),
        jobId: string('Needed only for a Session that works on no job yet, or to move it to another job.'),
      },
      ['sessionId', 'message'],
      async (params) => {
        const sessionId = required(params, 'sessionId');
        const message = required(params, 'message');
        assertNoPermissionPrompt(sessionId);
        // Text sent over an open question is lost and its Enter picks the first option.
        if (terminalManager.getSessionStateForSession(sessionId, userId)?.status === 'input_required') {
          throw new Error('This Session is showing a question. Choose an option with press_keys, or press escape to dismiss it and then send the message.');
        }
        const caller = await context.callerContext();
        const session = await control.showSession(sessionId, caller);
        const before = tasks.get(sessionId);
        const previous = before && { state: before.state, awaiting: before.awaiting, jobId: before.jobId };
        const named = text(params, 'jobId') || before?.jobId;
        const job = named ? jobs.require(named) : jobs.open({
          id: jobs.freeId(session.title),
          title: session.title,
          goal: message.slice(0, 300),
          projectName: getProject(session.projectId)?.display_name,
        });
        jobs.reopen(job);
        const task = tasks.expectAnswer(sessionId, {
          title: session.title,
          jobId: job.id,
          provider: session.provider,
          projectName: getProject(session.projectId)?.display_name,
          surface: context.surface(),
        });
        try {
          await control.promptSession({ sessionId, text: message }, caller);
        } catch (error) {
          try {
            if (!(error instanceof ControlOperationError) || error.code !== 'SESSION_RUNTIME_NOT_RUNNING') throw error;
            await resumeAndPrompt(sessionId, message);
            tasks.expectAnswer(sessionId, { title: session.title, jobId: job.id });
          } catch (failure) {
            if (previous) tasks.update(task, previous);
            else tasks.remove(sessionId);
            throw failure;
          }
        }
        if (!before) {
          void readHeadCommit(sessionId, caller.agentEnvironment).then((commit) => { task.startCommit = commit; });
        }
        jobs.log(job.id, 'started', session.title);
        return 'Sent.';
      },
    ),

    define(
      'read_session',
      'Read a Session\'s state, its progress card and what is on its screen now.',
      { sessionId: string('Exact Session ID.') },
      ['sessionId'],
      async (params) => {
        const sessionId = required(params, 'sessionId');
        const caller = await context.callerContext();
        const [snapshot, progress] = await Promise.all([
          control.readSession(sessionId, caller),
          control.sessionProgress({ ...caller, sessionId }).catch(() => null),
        ]);
        return {
          state: snapshot.runtimeState,
          progress: progress?.card ?? null,
          lastAnswer: snapshot.lifecyclePreview?.slice(0, 5_000),
          screen: snapshot.screen.split('\n').map((line) => line.trimEnd())
            .filter(Boolean).slice(-60).join('\n'),
        };
      },
    ),

    define(
      'read_changes',
      'Read what a Session changed in its Worktree since you handed it the work: commits, uncommitted files and the diff.',
      { sessionId: string('Exact Session ID.') },
      ['sessionId'],
      async (params) => {
        const sessionId = required(params, 'sessionId');
        return readChanges(
          sessionId, (await context.callerContext()).agentEnvironment, tasks.get(sessionId)?.startCommit,
        );
      },
    ),

    define(
      'show_pictures',
      'Send the user screenshots or other PNG or JPEG files a Session saved, when they asked to see them.',
      {
        jobId: JOB_ID,
        pictures: {
          type: 'array',
          description: `At most ${MAX_PICTURES}, in the order they should be seen.`,
          items: {
            type: 'object',
            properties: {
              path: string('Absolute path as the Session gave it.'),
              caption: string('What it shows, in a few words in the user\'s language.'),
            },
            required: ['path', 'caption'],
            additionalProperties: false,
          },
        },
      },
      ['jobId', 'pictures'],
      async (params) => {
        const job = jobs.require(required(params, 'jobId'));
        const given = list(params, 'pictures').map(record).slice(0, MAX_PICTURES);
        if (given.length === 0) throw new Error('pictures is required.');
        const { agentEnvironment } = await context.callerContext();
        const read = await Promise.all(given.map((item) => readAgentPicture(required(item, 'path'), agentEnvironment)));
        const shown: MasterPicture[] = [];
        for (const [index, picture] of read.entries()) {
          shown.push({ id: await keepPicture(picture), caption: required(given[index]!, 'caption').slice(0, 200) });
        }
        context.showPictures(job, shown);
        return 'The user sees them now.';
      },
    ),

    define(
      'press_keys',
      'Press keys in a Session that is showing a question with options. Returns the screen afterwards.',
      {
        sessionId: string('Exact Session ID.'),
        keys: {
          type: 'array',
          items: { type: 'string', enum: ['up', 'down', 'left', 'right', 'enter', 'escape'] },
          description: 'Pressed in order.',
        },
      },
      ['sessionId', 'keys'],
      async (params) => {
        const sessionId = required(params, 'sessionId');
        const keys = Array.isArray(params.keys) ? params.keys.filter(isTerminalNamedKey) : [];
        if (keys.length === 0) throw new Error('keys is required.');
        assertNoPermissionPrompt(sessionId);
        const caller = await context.callerContext();
        for (const key of keys) {
          // Menus drop keys that arrive in one burst.
          await control.sendSessionKeys({ sessionId, keys: [key] }, caller);
          await pause(KEY_INTERVAL_MS);
        }
        const snapshot = await control.readSession(sessionId, caller);
        return { state: snapshot.runtimeState, screen: snapshot.screen.trimEnd() };
      },
    ),

    define(
      'read_relayed',
      'Read a message that Tessera relayed to the user from a Session or an outside program.',
      { id: string('From the state Tessera attaches or the message the user replied to.') },
      ['id'],
      async (params) => {
        const id = required(params, 'id');
        const entry = store.data.entries.find((item) => item.relay && item.id === id);
        if (!entry) throw new Error('There is no such relayed message.');
        return `<relayed_message>\n${entry.text.replaceAll('</relayed_message>', '')}\n</relayed_message>`;
      },
    ),

    define(
      'stop_session',
      'Stop a running Session. Its conversation is kept and it can be continued later.',
      { sessionId: string('Exact Session ID.') },
      ['sessionId'],
      async (params) => {
        const sessionId = required(params, 'sessionId');
        const task = tasks.get(sessionId);
        if (task) tasks.update(task, { awaiting: false });
        await control.stopSession(sessionId, await context.callerContext());
        return 'Stopped.';
      },
    ),

    define(
      'archive_session',
      'Archive a Session: it stops and leaves the lists. Its Worktree and conversation are kept.',
      { sessionId: string('Exact Session ID.') },
      ['sessionId'],
      async (params) => {
        const sessionId = required(params, 'sessionId');
        const task = tasks.get(sessionId);
        if (task) tasks.update(task, { awaiting: false });
        await control.archiveSession(sessionId, await context.callerContext());
        tasks.remove(sessionId);
        return 'Archived.';
      },
    ),

    define(
      'open_session',
      'Show a Session in the user\'s open Tessera window.',
      { sessionId: string('Exact Session ID.') },
      ['sessionId'],
      async (params) => control.openSession(required(params, 'sessionId'), await context.callerContext()),
    ),

    define(
      'start_research',
      'Research a question on the web or read pages, in the background. You will be given the findings.',
      {
        jobId: JOB_ID,
        title: string('Short title the user will recognise, in their language.'),
        question: string('The full question, with every URL and the background needed to judge relevance.'),
      },
      ['jobId', 'title', 'question'],
      async (params) => {
        const question = required(params, 'question');
        const job = jobs.require(required(params, 'jobId'));
        jobs.reopen(job);
        const task = tasks.add({
          id: `research-${randomUUID()}`,
          jobId: job.id,
          kind: 'research',
          title: required(params, 'title').slice(0, 100),
          surface: context.surface(),
        });
        jobs.log(job.id, 'started', task.title);
        const { model, effort } = store.data.config;
        void runClaudeStep({
          userId,
          model: model === 'haiku' ? 'haiku' : 'sonnet',
          effort: effort === 'low' ? 'low' : 'medium',
          systemPrompt: RESEARCH_PROMPT,
          messages: [{ role: 'user', content: question, timestamp: Date.now() }],
          tools: [],
          builtInTools: 'WebSearch,WebFetch',
          maxTurns: 30,
          timeoutMs: RESEARCH_TIMEOUT_MS,
          signal: context.lifetime,
        }).then((result) => {
          const lastCall = result.content.map((block) => block.type).lastIndexOf('toolCall');
          const answer = result.content.slice(lastCall + 1)
            .flatMap((block) => block.type === 'text' ? [block.text] : []).join('\n').trim();
          if (!tasks.get(task.id)?.awaiting) return;
          tasks.finish(task, answer
            ? { kind: 'done', output: answer }
            : { kind: 'failed', reason: 'The research ended without an answer.' });
        }).catch((error) => {
          if (context.lifetime.aborted || !tasks.get(task.id)?.awaiting) return;
          tasks.finish(task, { kind: 'failed', reason: describeError(error) });
        });
        return 'Started. You will be given the findings.';
      },
    ),

    define(
      'save_note',
      'Keep a rule or fact for later, or correct one you already have. The user sees it and can undo it.',
      {
        noteId: string('Only to correct an existing note.'),
        kind: {
          type: 'string', enum: ['rule', 'fact'], description: 'rule: how work has to be done. fact: what you need to know.',
        },
        text: string('One short sentence in the user\'s language.'),
        projectId: string('Only when it holds for one Project: its ID from list_projects.'),
      },
      ['kind', 'text'],
      async (params) => {
        const projectId = text(params, 'projectId') || undefined;
        const project = projectId ? getProject(projectId) : undefined;
        if (projectId && !project) throw new Error('There is no such Project.');
        const note = notes.save({
          id: text(params, 'noteId') || undefined,
          kind: params.kind === 'rule' ? 'rule' : 'fact',
          text: required(params, 'text'),
          projectId,
          projectName: project?.display_name,
        });
        return `Saved as ${note.id}. Mention it to the user in a few words.`;
      },
    ),

    define(
      'delete_note',
      'Remove a note that no longer holds.',
      { noteId: string('From your notes.') },
      ['noteId'],
      async (params) => {
        notes.remove(required(params, 'noteId'));
        return 'Removed.';
      },
    ),

    define(
      'configure_master',
      'Change your own settings when the user asks. Applies from your next step.',
      {
        model: { type: 'string', enum: [...MASTER_MODELS] },
        effort: { type: 'string', enum: [...MASTER_EFFORTS] },
        telegramReports: {
          type: 'boolean', description: 'Whether work requested in the app is also reported to Telegram.',
        },
        proactive: {
          type: 'boolean',
          description: 'Whether Tessera looks at working Sessions for trouble and follows pull requests unasked.',
        },
      },
      [],
      async (params) => {
        context.configure(normalizeMasterConfig(params, store.data.config));
        return store.data.config;
      },
    ),
  ];
}
