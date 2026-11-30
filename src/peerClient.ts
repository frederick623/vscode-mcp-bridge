import { InstanceRecord, instanceUrl } from './registry';
import type { CallToolResult } from './mcpServer';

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
): Promise<CallToolResult> {
  const reply = await postRpc(
    instance,
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    timeoutMs,
  );
  if (reply?.error) throw new Error(`${instance.name}: ${reply.error.message}`);
  if (!reply?.result) throw new Error(`${instance.name}: empty response`);
  return reply.result;
}

export async function listTools(instance: InstanceRecord): Promise<{ name: string; description: string }[]> {
  const reply = await postRpc(instance, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 10_000);
  if (reply?.error) throw new Error(`${instance.name}: ${reply.error.message}`);
  return reply?.result?.tools ?? [];
}
