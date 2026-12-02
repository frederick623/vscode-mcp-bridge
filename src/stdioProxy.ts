#!/usr/bin/env node
/**
 * stdio <-> HTTP shim for MCP clients that cannot use dynamic ports/tokens.
 * The target window is looked up in the registry for every message, so the
 * same client config keeps working across VS Code restarts.
 *
 *   node stdioProxy.js [--workspace <path> | --instance <id-or-name>]
 *
 * Without arguments the window whose workspace contains the current working
 * directory is used, or the only running window.
 */
import * as readline from 'readline';
import { InstanceRecord, Registry, resolveInstance } from './registry';
import { postRpc } from './peerClient';

export function parseArgs(argv: string[]): { query?: string } {
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    if (flag === '--workspace' || flag === '--instance') {
      const value = inline ?? argv[++i];
      if (!value) throw new Error(`${flag} needs a value`);
      return { query: value };
    }
    if (flag === '--help' || flag === '-h') {
      throw new Error('Usage: vscode-mcp-bridge [--workspace <path> | --instance <id-or-name>]');
    }
    throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return {};
}

export function pickInstance(instances: InstanceRecord[], query: string | undefined, cwd: string): InstanceRecord {
  if (query) return resolveInstance(instances, query);
  if (instances.length === 1) return instances[0];
  return resolveInstance(instances, cwd);
}

export async function relay(line: string, registry: Registry, query: string | undefined, cwd: string): Promise<string | undefined> {
  let message: any;
  try {
    message = JSON.parse(line);
  } catch {
    return JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  try {
    const reply = await postRpc(pickInstance(registry.list(), query, cwd), message);
    return reply === undefined ? undefined : JSON.stringify(reply);
  } catch (err) {
    const isRequest = message && !Array.isArray(message) && message.id !== undefined && message.id !== null && message.method;
    if (!isRequest) return undefined;
    return JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: (err as Error).message } });
  }
}

function main(): void {
  let query: string | undefined;
  try {
    ({ query } = parseArgs(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(2);
  }
  const registry = new Registry();
  const pending = new Set<Promise<void>>();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const job = relay(line, registry, query, process.cwd()).then((out) => {
      if (out !== undefined) process.stdout.write(`${out}\n`);
    });
    pending.add(job);
    void job.finally(() => pending.delete(job));
  });
  rl.on('close', () => void Promise.allSettled([...pending]).then(() => process.exit(0)));
}

if (require.main === module) main();
