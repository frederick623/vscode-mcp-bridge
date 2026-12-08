import { InstanceRecord, instanceUrl } from './registry';
import type { CallToolResult } from './mcpServer';

export type Post = (instance: InstanceRecord, message: unknown, timeoutMs?: number) => Promise<any>;

/** The windows on the local machine of a remote (SSH, WSL, container) window, as seen by MCP Bridge Relay. */
export interface Relay {
  list(): Promise<InstanceRecord[]>;
  rpc(id: string, message: unknown, timeoutMs?: number): Promise<any>;
}

/** Sends one JSON-RPC message to a window. Resolves to undefined for notifications. */
export async function postRpc(instance: InstanceRecord, message: unknown, timeoutMs = 300_000): Promise<any> {
  let response: Response;
  try {
    response = await fetch(instanceUrl(instance), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${instance.token}`,
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const reason = (err as Error).name === 'TimeoutError' ? `timed out after ${timeoutMs} ms` : 'is not reachable';
    throw new Error(`VS Code window "${instance.name}" ${reason}`);
  }
  if (response.status === 202) return undefined;
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`VS Code window "${instance.name}" answered HTTP ${response.status}`);
  }
}

export async function callTool(
  instance: InstanceRecord,
  name: string,
  args: Record<string, unknown>,
  timeoutMs?: number,
  post: Post = postRpc,
): Promise<CallToolResult> {
  const reply = await post(
    instance,
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    timeoutMs,
  );
  if (reply?.error) throw new Error(`${instance.name}: ${reply.error.message}`);
  if (!reply?.result) throw new Error(`${instance.name}: empty response`);
  return reply.result;
}

/** Tools that only read; call_instance runs them in another window without asking the user first. */
export const READ_ONLY_TOOLS = new Set([
  'get_instance_info',
  'list_instances',
  'list_files',
  'read_file',
  'search_text',
  'get_diagnostics',
  'get_editor_state',
  'workspace_symbols',
  'document_symbols',
  'go_to_definition',
  'find_references',
  'get_hover',
  'get_agent_tasks',
]);

export const MAX_BATCH_CALLS = 20;

export interface BatchCall {
  tool: string;
  arguments: Record<string, unknown>;
}

/** Validates the "calls" argument of call_instance. */
export function batchCalls(value: unknown): BatchCall[] {
  if (!Array.isArray(value) || !value.length) throw new Error('calls must be a non-empty array of {"tool", "arguments"} objects.');
  if (value.length > MAX_BATCH_CALLS) throw new Error(`calls accepts at most ${MAX_BATCH_CALLS} entries.`);
  return value.map((call, i) => {
    const tool = typeof call?.tool === 'string' ? call.tool : '';
    if (!tool) throw new Error(`calls[${i}] has no tool name.`);
    // One hop only, so windows cannot bounce a request between each other.
    if (tool === 'call_instance') throw new Error('call_instance cannot be chained through another window.');
    const args = call.arguments ?? {};
    if (typeof args !== 'object' || Array.isArray(args)) throw new Error(`calls[${i}].arguments must be an object.`);
    return { tool, arguments: args as Record<string, unknown> };
  });
}

export function resultText(result: CallToolResult): string {
  return result.content.map((c) => (c.type === 'text' ? (c.text ?? '') : JSON.stringify(c))).join('\n');
}

export async function listTools(instance: InstanceRecord, post: Post = postRpc): Promise<{ name: string; description: string }[]> {
  const reply = await post(instance, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 10_000);
  if (reply?.error) throw new Error(`${instance.name}: ${reply.error.message}`);
  return reply?.result?.tools ?? [];
}
