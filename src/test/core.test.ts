import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { McpHttpServer, RawToolResult, ToolDefinition } from '../mcpServer';
import { callTool } from '../peerClient';
import { InstanceRecord, Registry, resolveInstance } from '../registry';
import { relay } from '../stdioProxy';

const tools: ToolDefinition[] = [
  {
    name: 'echo',
    description: 'echo',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, n: { type: 'integer' } }, required: ['text'] },
    handler: async (a) => ({ said: a.text }),
  },
  { name: 'boom', description: 'fails', inputSchema: { type: 'object', properties: {} }, handler: async () => { throw new Error('kaput'); } },
  { name: 'raw', description: 'raw', inputSchema: { type: 'object', properties: {} }, handler: async () => new RawToolResult({ content: [{ type: 'text', text: 'as-is' }], isError: true }) },
];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-bridge-test-'));
const registry = new Registry(dir);
const server = new McpHttpServer({ name: 'test', version: '1.0.0', token: 'secret', getTools: () => tools });
let me: InstanceRecord;

const record = (over: Partial<InstanceRecord>): InstanceRecord => ({
  id: 'aaaa1111', pid: process.pid, port: 1, token: 't', name: 'app', workspaceFolders: ['/work/app'], startedAt: '2026-01-01T00:00:00Z', ...over,
});

async function post(body: unknown, headers: Record<string, string> = { Authorization: 'Bearer secret' }) {
  const res = await fetch(`http://127.0.0.1:${me.port}/mcp`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

before(async () => {
  me = record({ port: await server.listen(0), token: 'secret' });
  registry.write(me);
});
after(async () => {
  await server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('rejects missing or wrong tokens and foreign origins', async () => {
  assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, {})).status, 401);
  assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: 'Bearer nope' })).status, 401);
  assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: 'Bearer secret', Origin: 'https://evil.example' })).status, 403);
});

test('initialize negotiates the protocol version', async () => {
  const known = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  assert.equal(known.json.result.protocolVersion, '2024-11-05');
  assert.deepEqual(known.json.result.capabilities, { tools: { listChanged: false } });
  const unknown = await post({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(unknown.json.result.protocolVersion, '2025-11-25');
});

test('notifications get 202, unknown methods and bad JSON get JSON-RPC errors', async () => {
  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.equal((await post({ jsonrpc: '2.0', id: 3, method: 'resources/list' })).json.error.code, -32601);
  const bad = await post('{nope');
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, -32700);
});

test('tools/list hides handlers; tools/call returns results, tool errors and validation errors', async () => {
  const list = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(list.json.result.tools.map((t: any) => Object.keys(t).sort()), tools.map(() => ['description', 'inputSchema', 'name']));

  const call = (name: string, args?: object) => post({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } });
  assert.deepEqual(JSON.parse((await call('echo', { text: 'hi' })).json.result.content[0].text), { said: 'hi' });
  assert.deepEqual((await call('boom')).json.result, { content: [{ type: 'text', text: 'kaput' }], isError: true });
  assert.equal((await call('raw')).json.result.content[0].text, 'as-is');
  assert.match((await call('echo', {})).json.result.content[0].text, /Missing required argument "text"/);
  assert.match((await call('echo', { text: 'x', n: 'one' })).json.result.content[0].text, /must be of type integer/);
  assert.equal((await call('nope')).json.error.code, -32602);
});

test('batches are answered together, without entries for notifications', async () => {
  const res = await post([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'ping' }]);
  assert.deepEqual(res.json.map((r: any) => r.id), [1, 2]);
});

test('registry lists live instances and prunes entries of dead processes', () => {
  registry.write(record({ id: 'dead0000', pid: 2 ** 22 + 12345 }));
  assert.deepEqual(registry.list().map((i) => i.id), [me.id]);
  assert.equal(fs.existsSync(path.join(dir, 'dead0000.json')), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, `${me.id}.json`)).mode & 0o077, 0);
});

test('resolveInstance matches id, name, folder and nested paths, and reports ambiguity', () => {
  const a = record({});
  const b = record({ id: 'bbbb2222', name: 'api', workspaceFolders: ['/work/api'] });
  const c = record({ id: 'cccc3333', name: 'api', workspaceFolders: ['/other/api'] });
  assert.equal(resolveInstance([a, b], 'bbbb2222'), b);
  assert.equal(resolveInstance([a, b], 'APP'), a);
  assert.equal(resolveInstance([a, b], '/work/api/src/index.ts'), b);
  assert.equal(resolveInstance([a, b, c], '/other/api'), c);
  assert.throws(() => resolveInstance([a, b, c], 'api'), /matches several/);
  assert.throws(() => resolveInstance([a, b], 'web'), /No VS Code window matches "web"\. Running: app/);
  assert.throws(() => resolveInstance([], 'web'), /No VS Code window with MCP Bridge is running/);
});

test('peer client and stdio proxy reach the instance through the registry', async () => {
  assert.equal((await callTool(me, 'echo', { text: 'peer' })).content[0].text, JSON.stringify({ said: 'peer' }, null, 2));

  const reply = await relay(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'echo', arguments: { text: 'via stdio' } } }), registry, undefined, '/');
  assert.match(JSON.parse(reply!).result.content[0].text, /via stdio/);
  assert.equal(await relay(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), registry, undefined, '/'), undefined);

  const missing = await relay(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' }), registry, 'nothing-here', '/');
  assert.deepEqual(JSON.parse(missing!).id, 6);
  assert.match(JSON.parse(missing!).error.message, /No VS Code window matches/);
});
