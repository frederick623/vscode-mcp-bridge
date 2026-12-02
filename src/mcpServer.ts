import * as http from 'http';
import { timingSafeEqual } from 'crypto';
import type { AddressInfo } from 'net';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BODY_BYTES = 16 * 1024 * 1024;

export interface JsonSchema {
  type: 'object';
  properties: Record<string, { type: string; description?: string; [k: string]: unknown }>;
  required?: string[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
  handler(args: Record<string, unknown>): Promise<unknown>;
}

export interface CallToolResult {
  content: { type: string; text?: string; [k: string]: unknown }[];
  isError?: boolean;
  [k: string]: unknown;
}

/** Lets a handler return an already formatted MCP result (used when relaying a peer's answer). */
export class RawToolResult {
  constructor(readonly result: CallToolResult) {}
}

export interface McpServerOptions {
  name: string;
  version: string;
  token: string;
  instructions?: string | (() => string);
  /** `scope` is the ?scope= value of the request URL, letting one server offer a reduced tool set. */
  getTools(scope?: string): ToolDefinition[];
  log?(message: string): void;
}

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function rpcError(id: RpcMessage['id'], code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function typeOf(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  if (typeof value === 'number' && Number.isInteger(value)) return 'integer';
  return typeof value;
}

export function validateArgs(schema: JsonSchema, args: Record<string, unknown>): string | undefined {
  for (const key of schema.required ?? []) {
    if (args[key] === undefined || args[key] === null) return `Missing required argument "${key}"`;
  }
  for (const [key, value] of Object.entries(args)) {
    const prop = schema.properties[key];
    if (!prop || value === undefined || value === null) continue;
    const actual = typeOf(value);
    if (actual !== prop.type && !(prop.type === 'number' && actual === 'integer')) {
      return `Argument "${key}" must be of type ${prop.type}, got ${actual}`;
    }
  }
  return undefined;
}

export function toToolResult(value: unknown): CallToolResult {
  if (value instanceof RawToolResult) return value.result;
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2);
  return { content: [{ type: 'text', text }] };
}

/**
 * Minimal MCP server speaking the Streamable HTTP transport in its stateless
 * form: every POST carries one JSON-RPC message (or a batch) and is answered
 * with plain JSON. No server-initiated messages, so GET is not offered.
 */
export class McpHttpServer {
  private server?: http.Server;

  constructor(private readonly options: McpServerOptions) {}

  async listen(preferredPort: number): Promise<number> {
    try {
      return await this.tryListen(preferredPort);
    } catch (err) {
      if (preferredPort !== 0 && (err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        this.options.log?.(`Port ${preferredPort} is in use, falling back to a free port`);
        return this.tryListen(0);
      }
      throw err;
    }
  }

  private tryListen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handleHttp(req, res).catch((err) => {
          this.options.log?.(`Unhandled error: ${err?.stack ?? err}`);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      });
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        this.server = server;
        resolve((server.address() as AddressInfo).port);
      });
    });
  }

  close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return Promise.resolve();
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  toolNames(scope?: string): string[] {
    return this.options.getTools(scope).map((t) => t.name);
  }

  private authorized(req: http.IncomingMessage): boolean {
    const expected = Buffer.from(`Bearer ${this.options.token}`);
    const actual = Buffer.from(req.headers.authorization ?? '');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      if (body === undefined) {
        res.writeHead(status, headers).end();
      } else {
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body));
      }
    };

    // Browsers always send Origin on cross-site POSTs; no legitimate MCP client is a web page.
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) {
      return send(403, rpcError(null, -32000, 'Forbidden origin'));
    }
    const [pathname, query = ''] = (req.url ?? '').split('?');
    const scope = new URLSearchParams(query).get('scope') ?? undefined;
    if (pathname !== '/mcp') return send(404, rpcError(null, -32000, 'Not found'));
    if (!this.authorized(req)) {
      return send(401, rpcError(null, -32000, 'Unauthorized'), { 'WWW-Authenticate': 'Bearer' });
    }
    if (req.method !== 'POST') return send(405, rpcError(null, -32000, 'Method not allowed'), { Allow: 'POST' });

    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      const tooLarge = (err as Error).message === 'too large';
      return send(tooLarge ? 413 : 400, rpcError(null, -32700, tooLarge ? 'Request too large' : 'Parse error'));
    }

    if (Array.isArray(body)) {
      if (body.length === 0) return send(400, rpcError(null, -32600, 'Invalid Request'));
      const responses = (await Promise.all(body.map((m) => this.handleMessage(m, scope)))).filter((r) => r !== undefined);
      return responses.length ? send(200, responses) : send(202);
    }
    const response = await this.handleMessage(body as RpcMessage, scope);
    return response === undefined ? send(202) : send(200, response);
  }

  /** Returns the JSON-RPC response, or undefined for notifications. */
  async handleMessage(message: RpcMessage, scope?: string): Promise<object | undefined> {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') {
      return rpcError(null, -32600, 'Invalid Request');
    }
    if (typeof message.method !== 'string') {
      // A response from the client to a server request; we never send any.
      return 'id' in message && !('result' in message) && !('error' in message)
        ? rpcError(message.id, -32600, 'Invalid Request')
        : undefined;
    }
    if (message.id === undefined || message.id === null) return undefined;

    const { id, method } = message;
    const params = message.params ?? {};
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });

    switch (method) {
      case 'initialize': {
        const requested = params.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested as string)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        const instructions = typeof this.options.instructions === 'function' ? this.options.instructions() : this.options.instructions;
        return ok({
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: this.options.name, version: this.options.version },
          ...(instructions ? { instructions } : {}),
        });
      }
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({
          tools: this.options.getTools(scope).map(({ name, description, inputSchema, annotations }) => ({
            name,
            description,
            inputSchema,
            ...(annotations ? { annotations } : {}),
          })),
        });
      case 'tools/call': {
        const tool = this.options.getTools(scope).find((t) => t.name === params.name);
        if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(params.name)}`);
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        if (typeOf(args) !== 'object') return rpcError(id, -32602, 'Tool arguments must be an object');
        const invalid = validateArgs(tool.inputSchema, args);
        if (invalid) return ok({ content: [{ type: 'text', text: invalid }], isError: true });
        try {
          return ok(toToolResult(await tool.handler(args)));
        } catch (err) {
          const text = err instanceof Error ? err.message : String(err);
          this.options.log?.(`Tool ${tool.name} failed: ${text}`);
          return ok({ content: [{ type: 'text', text }], isError: true });
        }
      }
      default:
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('too large'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
