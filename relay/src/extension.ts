import * as vscode from 'vscode';
import { postRpc } from '../../src/peerClient';
import { InstanceRecord, Registry, toPublic } from '../../src/registry';

/**
 * Local half of MCP Bridge for remote (SSH, WSL, container) windows. Runs in the window's local extension
 * host, so it sees the same registry as the local windows. The remote half calls its commands to list
 * itself there (behind a port VS Code forwards) and to reach the local windows.
 */

const ID = /^[A-Za-z0-9_-]{1,64}$/;

let registry: Registry | undefined;
const published = new Set<string>();

function checkId(value: unknown): string {
  if (typeof value !== 'string' || !ID.test(value)) throw new Error('Invalid instance id.');
  return value;
}

/** Copies the fields of a record sent by the remote half, refusing anything malformed. */
function checkRecord(value: unknown): InstanceRecord {
  const r = (value ?? {}) as Record<string, unknown>;
  const port = r.port;
  if (
    typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 ||
    typeof r.token !== 'string' || !r.token ||
    typeof r.name !== 'string' ||
    typeof r.startedAt !== 'string' ||
    !Array.isArray(r.workspaceFolders) || !r.workspaceFolders.every((f) => typeof f === 'string')
  ) {
    throw new Error('Invalid instance record.');
  }
  return {
    id: checkId(r.id),
    // Tied to this window's local extension host, so the entry goes away with the window even after a crash.
    pid: process.pid,
    port,
    token: r.token,
    name: r.name,
    workspaceFolders: r.workspaceFolders as string[],
    startedAt: r.startedAt,
    ...(typeof r.role === 'string' && r.role ? { role: r.role } : {}),
    ...(typeof r.roleDescription === 'string' && r.roleDescription ? { roleDescription: r.roleDescription } : {}),
  };
}

export function activate(context: vscode.ExtensionContext): void {
  const reg = (registry = new Registry());
  context.subscriptions.push(
    vscode.commands.registerCommand('mcpBridgeRelay.publish', (value: unknown) => {
      const record = checkRecord(value);
      if (!published.has(record.id) && reg.list().some((i) => i.id === record.id)) {
        throw new Error(`Instance id ${record.id} belongs to another window.`);
      }
      reg.write(record);
      published.add(record.id);
    }),
    vscode.commands.registerCommand('mcpBridgeRelay.unpublish', (value: unknown) => {
      const id = checkId(value);
      if (!published.delete(id)) return;
      reg.remove(id);
    }),
    vscode.commands.registerCommand('mcpBridgeRelay.list', () => reg.list().map((i) => toPublic(i))),
    vscode.commands.registerCommand('mcpBridgeRelay.rpc', (value: unknown, message: unknown, timeoutMs?: number) => {
      const id = checkId(value);
      const target = reg.list().find((i) => i.id === id);
      if (!target) throw new Error(`VS Code window ${id} is no longer running.`);
      return postRpc(target, message, typeof timeoutMs === 'number' ? timeoutMs : undefined);
    }),
  );
}

export function deactivate(): void {
  for (const id of published) registry?.remove(id);
  published.clear();
}
