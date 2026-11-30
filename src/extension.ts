import { randomBytes } from 'crypto';
import * as vscode from 'vscode';
import { McpHttpServer } from './mcpServer';
import { InstanceRecord, Registry, instanceUrl } from './registry';
import { createTools } from './tools';

let registry: Registry | undefined;
let server: McpHttpServer | undefined;
let self: InstanceRecord | undefined;

function workspaceName(): string {
  return vscode.workspace.name ?? 'Untitled window';
}

function workspaceFolders(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => (f.uri.scheme === 'file' ? f.uri.fsPath : f.uri.toString()));
}

function peers(): InstanceRecord[] {
  return registry && self ? registry.list().filter((i) => i.id !== self!.id) : [];
}

/** Labels shown in the MCP server list; disambiguated when two windows share a name. */
function peerLabels(list: InstanceRecord[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const p of list) counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
  return new Map(list.map((p) => [p.id, `VS Code: ${p.name}${counts.get(p.name)! > 1 ? ` (${p.id})` : ''}`]));
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel('MCP Bridge', { log: true });
  const version: string = context.extension.packageJSON.version;
  const reg = (registry = new Registry());
  const id = randomBytes(4).toString('hex');
  const token = randomBytes(32).toString('hex');
  const startedAt = new Date().toISOString();

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 0);
  status.command = 'mcpBridge.showInstances';
  const peersChanged = new vscode.EventEmitter<void>();
  context.subscriptions.push(log, status, peersChanged);

  const publish = (port: number) => {
    self = { id, pid: process.pid, port, token, name: workspaceName(), workspaceFolders: workspaceFolders(), startedAt };
    reg.write(self);
  };

  let lastPeers = '';
  const refresh = () => {
    if (!self) return;
    const list = peers();
    status.text = `$(plug) MCP :${self.port}`;
    status.tooltip = `MCP Bridge — this window is an MCP server at ${instanceUrl(self)}\n${list.length} other window${list.length === 1 ? '' : 's'} connected`;
    status.show();
    const snapshot = JSON.stringify(list.map((p) => [p.id, p.port, p.name]));
    if (snapshot !== lastPeers) {
      lastPeers = snapshot;
      peersChanged.fire();
    }
  };

  const start = async () => {
    await server?.close();
    server = new McpHttpServer({
      name: `vscode-mcp-bridge (${workspaceName()})`,
      version,
      token,
      instructions:
        `This server is the VS Code window "${workspaceName()}". Paths are relative to its workspace. ` +
        'Use list_instances and call_instance to reach other open VS Code windows.',
      getTools: () => createTools({ registry: reg, self: () => self! }),
      log: (m) => log.warn(m),
    });
    const port = await server.listen(vscode.workspace.getConfiguration('mcpBridge').get<number>('port', 0));
    publish(port);
    log.info(`Serving "${workspaceName()}" (id ${id}) at ${instanceUrl(self!)}`);
    refresh();
  };

  try {
    await start();
  } catch (err) {
    log.error(`Could not start the MCP server: ${err}`);
    void vscode.window.showErrorMessage(`MCP Bridge could not start its server: ${(err as Error).message}`);
    return;
  }

  context.subscriptions.push(
    reg.watch(refresh),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (self) publish(self.port);
      refresh();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('mcpBridge.port')) void start().catch((err) => log.error(String(err)));
      if (e.affectsConfiguration('mcpBridge.exposePeersToChat')) peersChanged.fire();
    }),
    vscode.commands.registerCommand('mcpBridge.restart', () => start()),
    vscode.commands.registerCommand('mcpBridge.showLog', () => log.show()),
    vscode.commands.registerCommand('mcpBridge.showInstances', async () => {
      const items: (vscode.QuickPickItem & { action?: string })[] = [
        { label: `$(circle-filled) ${self!.name}`, description: `this window · port ${self!.port}`, detail: self!.workspaceFolders.join(', ') },
        ...peers().map((p) => ({ label: `$(window) ${p.name}`, description: `id ${p.id} · port ${p.port}`, detail: p.workspaceFolders.join(', ') })),
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        { label: '$(copy) Copy connection config for this window…', action: 'mcpBridge.copyConfig' },
        { label: '$(output) Show log', action: 'mcpBridge.showLog' },
      ];
      const picked = await vscode.window.showQuickPick(items, { title: 'MCP Bridge — running VS Code windows' });
      if (picked?.action) await vscode.commands.executeCommand(picked.action);
    }),
    vscode.commands.registerCommand('mcpBridge.copyConfig', async () => {
      const key = `vscode-${workspaceName().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'window'}`;
      const folder = self!.workspaceFolders[0];
      const picked = await vscode.window.showQuickPick(
        [
          {
            label: 'stdio proxy',
            detail: 'Stable across restarts. For Claude Desktop/Code, Cursor, Copilot CLI and other clients that launch a command.',
            config: {
              mcpServers: {
                [key]: { command: 'node', args: [context.asAbsolutePath('out/stdioProxy.js'), ...(folder ? ['--workspace', folder] : ['--instance', id])] },
              },
            },
          },
          {
            label: 'HTTP',
            detail: 'Direct URL with bearer token. Contains a secret and changes whenever this window restarts.',
            config: { servers: { [key]: { type: 'http', url: instanceUrl(self!), headers: { Authorization: `Bearer ${token}` } } } },
          },
        ],
        { title: 'MCP Bridge — copy connection config for this window' },
      );
      if (!picked) return;
      await vscode.env.clipboard.writeText(JSON.stringify(picked.config, null, 2));
      void vscode.window.showInformationMessage(`MCP Bridge: ${picked.label} config copied to the clipboard.`);
    }),
  );

  // Makes the other windows show up as MCP servers in this window's chat/agent mode.
  if (typeof vscode.lm?.registerMcpServerDefinitionProvider === 'function') {
    context.subscriptions.push(
      vscode.lm.registerMcpServerDefinitionProvider('mcpBridge.peers', {
        onDidChangeMcpServerDefinitions: peersChanged.event,
        provideMcpServerDefinitions: () => {
          if (!vscode.workspace.getConfiguration('mcpBridge').get<boolean>('exposePeersToChat', true)) return [];
          const list = peers();
          const labels = peerLabels(list);
          return list.map(
            (p) =>
              // The version changes with every peer restart so VS Code re-reads its tool list.
              new vscode.McpHttpServerDefinition(labels.get(p.id)!, vscode.Uri.parse(instanceUrl(p)), { Authorization: `Bearer ${p.token}` }, `${version}+${p.id}`),
          );
        },
      }),
    );
  } else {
    log.info('This VS Code version has no MCP server provider API; other windows are reachable only through call_instance.');
  }
}

export async function deactivate(): Promise<void> {
  if (self) registry?.remove(self.id);
  self = undefined;
  await server?.close();
  server = undefined;
}
