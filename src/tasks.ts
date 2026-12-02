import { randomBytes } from 'crypto';

export type TaskStatus = 'running' | 'done' | 'failed';

export interface AgentTask {
  id: string;
  task: string;
  requester?: string;
  status: TaskStatus;
  createdAt: string;
  finishedAt?: string;
  result?: string;
}

const MAX_TASKS = 50;

/** Jobs other windows handed to this window's agent, kept in memory until the window closes. */
export class TaskStore {
  private readonly tasks = new Map<string, AgentTask>();
  private readonly waiters = new Map<string, (() => void)[]>();

  create(task: string, requester?: string): AgentTask {
    const entry: AgentTask = { id: randomBytes(3).toString('hex'), task, ...(requester ? { requester } : {}), status: 'running', createdAt: new Date().toISOString() };
    this.tasks.set(entry.id, entry);
    for (const [id, old] of this.tasks) {
      if (this.tasks.size <= MAX_TASKS) break;
      if (old.status !== 'running') this.tasks.delete(id);
    }
    return entry;
  }

  get(id: string): AgentTask {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`Unknown task "${id}". Known tasks: ${[...this.tasks.keys()].join(', ') || 'none'}.`);
    return task;
  }

  list(): AgentTask[] {
    return [...this.tasks.values()];
  }

  report(id: string, status: Exclude<TaskStatus, 'running'>, result: string): AgentTask {
    const task = this.get(id);
    task.status = status;
    task.result = result;
    task.finishedAt = new Date().toISOString();
    for (const wake of this.waiters.get(id) ?? []) wake();
    this.waiters.delete(id);
    return task;
  }

  /** Resolves when the task has been reported or after `timeoutMs`, whichever comes first. */
  wait(id: string, timeoutMs: number): Promise<AgentTask> {
    const task = this.get(id);
    if (task.status !== 'running' || timeoutMs <= 0) return Promise.resolve(task);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve(task);
      };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.set(id, [...(this.waiters.get(id) ?? []), done]);
    });
  }
}

export function taskPrompt(task: AgentTask, hubLabel: string): string {
  return (
    `[MCP Bridge task ${task.id}${task.requester ? ` requested by ${task.requester}` : ''}]\n\n${task.task}\n\n` +
    `When you have finished, or cannot proceed, call the report_task_result tool of the "${hubLabel}" MCP server with ` +
    `taskId "${task.id}", a status (done or failed) and a summary of what you found and changed. The requester only sees that summary.`
  );
}
