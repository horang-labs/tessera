import { randomUUID } from 'node:crypto';
import type { SessionActivity } from '@/lib/terminal/session-activity-observers';
import type { MasterStore, StoredTask } from './store';
import type { MasterTask } from './types';

const LAST_ANSWER_CHARS = 600;
/** Outside bypass mode Claude Code announces these as permissions, but Enter would pick an answer. */
const QUESTION_TOOLS = /^(AskUserQuestion|ExitPlanMode)\b/;

/** Whether a waiting Session asks for a permission, which only the user may give. */
export function isPermissionPrompt(hookEvent: string | undefined, preview = ''): boolean {
  return hookEvent === 'PermissionRequest'
    ? !QUESTION_TOOLS.test(preview)
    : hookEvent === 'Notification' && /permission|approv/i.test(preview);
}

export type TaskReport =
  | { kind: 'done'; output: string }
  | { kind: 'question'; text: string }
  | { kind: 'stopped' }
  | { kind: 'failed'; reason: string };

export interface TaskTrackerListener {
  changed(): void;
  /** The Master has to hear about this. */
  report(task: StoredTask, report: TaskReport): void;
  permissionOpened(task: StoredTask): void;
  permissionClosed(requestId: string): void;
}

/** Follows the work the Master handed out from the signals Sessions already send. */
export class TaskTracker {
  constructor(
    private readonly store: MasterStore,
    private readonly listener: TaskTrackerListener,
  ) {}

  list(): StoredTask[] {
    return this.store.data.tasks;
  }

  get(id: string): StoredTask | undefined {
    return this.store.data.tasks.find((task) => task.id === id);
  }

  add(task: Pick<MasterTask, 'id' | 'jobId' | 'kind' | 'title'> & Partial<StoredTask>): StoredTask {
    const now = Date.now();
    const added: StoredTask = {
      state: 'running', awaiting: true, createdAt: now, updatedAt: now, ...task,
    };
    this.store.data.tasks = [...this.store.data.tasks.filter((item) => item.id !== task.id), added];
    this.listener.changed();
    return added;
  }

  update(task: StoredTask, patch: Partial<StoredTask>): void {
    const closed = task.permission && 'permission' in patch && patch.permission?.id !== task.permission.id
      ? task.permission.id
      : null;
    Object.assign(task, patch, { updatedAt: Date.now() });
    this.listener.changed();
    if (closed) this.listener.permissionClosed(closed);
  }

  remove(id: string): void {
    const task = this.get(id);
    if (!task) return;
    if (task.permission) this.update(task, { permission: undefined });
    this.store.data.tasks = this.store.data.tasks.filter((item) => item !== task);
    this.listener.changed();
  }

  /** The Master gave this Session something to do and wants to hear the outcome. */
  expectAnswer(id: string, details: { title: string; jobId: string } & Partial<StoredTask>): StoredTask {
    const task = this.get(id);
    if (!task) return this.add({ id, kind: 'session', ...details });
    this.update(task, {
      state: 'running', awaiting: true, permission: undefined, jobId: details.jobId,
      health: undefined, looks: undefined, troubleReported: undefined,
    });
    return task;
  }

  finish(task: StoredTask, report: TaskReport): void {
    this.update(task, {
      state: report.kind === 'done' ? 'done' : 'stopped',
      awaiting: false,
      permission: undefined,
      health: undefined,
      ...(report.kind === 'done' ? { lastAnswer: report.output.slice(0, LAST_ANSWER_CHARS) } : {}),
    });
    this.listener.report(task, report);
  }

  /** The Session waits for an answer before it can go on. */
  ask(task: StoredTask, text: string): void {
    this.update(task, { state: 'question', permission: undefined });
    if (task.awaiting) this.listener.report(task, { kind: 'question', text });
  }

  handle(activity: SessionActivity): void {
    if (activity.kind === 'rebound') {
      const moved = this.get(activity.previousSessionId);
      if (moved && !this.get(activity.sessionId)) this.update(moved, { id: activity.sessionId });
      return;
    }
    const task = this.get(activity.sessionId);
    if (!task) return;
    if (activity.kind === 'runtime') {
      if (activity.running) return;
      if (task.awaiting) this.finish(task, { kind: 'stopped' });
      else if (task.permission || task.state === 'running') {
        this.update(task, { state: 'stopped', permission: undefined });
      }
      return;
    }

    const { status, hookEvent, stateAt, preview = '' } = activity;
    if (status === 'running') {
      if (task.state !== 'running' || task.permission) {
        this.update(task, { state: 'running', permission: undefined });
      }
    } else if (status === 'completed') {
      if (task.awaiting) this.finish(task, { kind: 'done', output: preview });
      else this.update(task, {
        state: 'done', permission: undefined, lastAnswer: preview.slice(0, LAST_ANSWER_CHARS),
      });
    } else if (status === 'idle') {
      // Escape in the app: the user is at that Session and took over.
      if (hookEvent === 'InterruptFallback') {
        this.update(task, { state: 'stopped', awaiting: false, permission: undefined });
      }
    } else if (status === 'input_required') {
      this.handleInputRequired(task, hookEvent, stateAt, preview);
    }
  }

  private handleInputRequired(
    task: StoredTask,
    hookEvent: string,
    stateAt: number,
    preview: string,
  ): void {
    // Claude Code announces an open prompt a second time a few seconds later.
    if (hookEvent === 'Notification' && task.state === 'question') return;
    if (hookEvent === 'Notification' && task.permission) {
      this.update(task, { permission: { ...task.permission, stateAt } });
      return;
    }
    if (isPermissionPrompt(hookEvent, preview)) {
      this.update(task, {
        state: 'permission',
        permission: {
          id: randomUUID().replaceAll('-', '').slice(0, 12),
          text: preview,
          stateAt,
          // Without "Tool: what it does" the user would allow something unseen.
          truncated: hookEvent !== 'PermissionRequest' || !/^[^:]+: \S/.test(preview)
            || preview.endsWith('…'),
        },
      });
      this.listener.permissionOpened(task);
      return;
    }
    if (task.state !== 'question') this.ask(task, preview);
  }
}
