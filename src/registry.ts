import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface InstanceRecord {
  id: string;
  pid: number;
  port: number;
  token: string;
  name: string;
  workspaceFolders: string[];
  startedAt: string;
  /** What the window is for, e.g. "backend" or "prod-logs"; set by its user. */
  role?: string;
  roleDescription?: string;
  /** Window on the local machine of a remote window, reached through MCP Bridge Relay rather than over HTTP. */
  relayed?: boolean;
}

export type PublicInstance = Omit<InstanceRecord, 'token' | 'pid'> & { isSelf?: boolean };

export function defaultRegistryDir(): string {
  return process.env.VSCODE_MCP_BRIDGE_DIR || path.join(os.homedir(), '.vscode-mcp-bridge', 'instances');
}

export function instanceUrl(instance: Pick<InstanceRecord, 'port'>): string {
  return `http://127.0.0.1:${instance.port}/mcp`;
}

export function toPublic(instance: InstanceRecord, selfId?: string): PublicInstance {
  const { token: _token, pid: _pid, ...rest } = instance;
  return selfId === undefined ? rest : { ...rest, isSelf: instance.id === selfId };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isRecord(value: unknown): value is InstanceRecord {
  const r = value as InstanceRecord;
  return (
    !!r &&
    typeof r.id === 'string' &&
    typeof r.pid === 'number' &&
    typeof r.port === 'number' &&
    typeof r.token === 'string' &&
    typeof r.name === 'string' &&
    Array.isArray(r.workspaceFolders)
  );
}

/**
 * One JSON file per running window in a directory private to the user. The
 * files hold the bearer tokens, so the directory doubles as the trust
 * boundary: whoever can read it may talk to every window.
 */
export class Registry {
  constructor(readonly dir: string = defaultRegistryDir()) {}

  private file(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }

  write(record: InstanceRecord): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file(record.id)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file(record.id));
  }

  remove(id: string): void {
    fs.rmSync(this.file(id), { force: true });
  }

  /** Live instances, oldest first. Entries left behind by dead processes are deleted. */
  list(): InstanceRecord[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const result: InstanceRecord[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(this.dir, name);
      try {
        const record = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!isRecord(record)) continue;
        if (isAlive(record.pid)) result.push(record);
        else fs.rmSync(file, { force: true });
      } catch {
        // Being written or already removed by its owner.
      }
    }
    return result.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
  }

  /** Calls back (debounced) whenever the set of instances may have changed. */
  watch(onChange: () => void): { dispose(): void } {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    let timer: NodeJS.Timeout | undefined;
    const trigger = () => {
      clearTimeout(timer);
      timer = setTimeout(onChange, 150);
    };
    let watcher: fs.FSWatcher | undefined;
    try {
      watcher = fs.watch(this.dir, trigger);
      watcher.on('error', () => undefined);
    } catch {
      // Polling below still covers it.
    }
    // Catches windows that crashed without removing their entry.
    const poll = setInterval(onChange, 10_000);
    poll.unref();
    return {
      dispose() {
        clearTimeout(timer);
        clearInterval(poll);
        watcher?.close();
      },
    };
  }
}

function normalize(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

function contains(folder: string, target: string): boolean {
  const rel = path.relative(normalize(folder), normalize(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Finds the instance a human or agent means by `query`: an id, a workspace
 * name, a role, or a path equal to / inside one of its workspace folders.
 */
export function resolveInstance(instances: InstanceRecord[], query: string): InstanceRecord {
  const q = query.trim();
  const lower = q.toLowerCase();
  const looksLikePath = path.isAbsolute(q);
  const tiers: ((i: InstanceRecord) => boolean)[] = [
    (i) => i.id === q,
    (i) => i.name.toLowerCase() === lower,
    (i) => i.role?.toLowerCase() === lower,
    (i) => looksLikePath && i.workspaceFolders.some((f) => normalize(f) === normalize(q)),
    (i) => i.workspaceFolders.some((f) => path.basename(f).toLowerCase() === lower),
    (i) => looksLikePath && i.workspaceFolders.some((f) => contains(f, q)),
    (i) => i.id.startsWith(q) || i.name.toLowerCase().includes(lower),
  ];
  for (const tier of tiers) {
    const matches = instances.filter(tier);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(
        `"${query}" matches several VS Code windows: ${describe(matches)}. Use the id to pick one.`,
      );
    }
  }
  throw new Error(
    instances.length
      ? `No VS Code window matches "${query}". Running: ${describe(instances)}.`
      : 'No VS Code window with MCP Bridge is running.',
  );
}

function describe(instances: InstanceRecord[]): string {
  return instances.map((i) => `${i.name} (id ${i.id}${i.role ? `, role ${i.role}` : ''})`).join(', ');
}
