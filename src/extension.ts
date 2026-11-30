import { createHash, randomBytes } from 'crypto';
import * as vscode from 'vscode';
import { McpHttpServer } from './mcpServer';
import { InstanceRecord, Registry, instanceUrl } from './registry';
import type { WindowRole } from './role';
import { detectRole, pickModel } from './roleDetector';
import { TaskStore } from './tasks';
import { createTools, HUB_LABEL, HUB_TOOLS } from './tools';

const AUTO_ROLE_KEY = 'detectedRole';
const OFFERED_KEY = 'roleDetectionOffered';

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
  return new Map(list.map((p) => [p.id, `VS Code: ${p.name}${p.role ? ` [${p.role}]` : ''}${counts.get(p.name)! > 1 ? ` (${p.id})` : ''}`]));
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel('MCP Bridge', { log: true });
  const version: string = context.extension.packageJSON.version;
  const reg = (registry = new Registry());
  const id = randomBytes(4).toString('hex');
  const token = randomBytes(32).toString('hex');
  const startedAt = new Date().toISOString();
  const tasks = new TaskStore();

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 0);
  status.command = 'mcpBridge.showInstances';
  const peersChanged = new vscode.EventEmitter<void>();
  context.subscriptions.push(log, status, peersChanged);

  /** The role the user set, or else the one the language model deduced for this workspace. */
  const currentRole = (): WindowRole => {
    const config = vscode.workspace.getConfiguration('mcpBridge');
    const role = config.get<string>('role', '').trim();
    const description = config.get<string>('roleDescription', '').trim();
    if (role) return { role, description };
    const detected = context.workspaceState.get<WindowRole>(AUTO_ROLE_KEY);
    return { role: detected?.role ?? '', description: description || detected?.description || '' };
  };

  const publish = (port: number) => {
    const { role, description: roleDescription } = currentRole();
    self = {
      id, pid: process.pid, port, token, name: workspaceName(), workspaceFolders: workspaceFolders(), startedAt,
      ...(role ? { role } : {}),
      ...(roleDescription ? { roleDescription } : {}),
    };
    reg.write(self);
  };

  let lastPeers = '';
  const refresh = () => {
    if (!self) return;
    const list = peers();
    status.text = `$(plug) MCP :${self.port}${self.role ? ` · ${self.role}` : ''}`;
    status.tooltip = `MCP Bridge — this window is an MCP server at ${instanceUrl(self)}\n${list.length} other window${list.length === 1 ? '' : 's'} connected`;
    status.show();
    const snapshot = JSON.stringify(list.map((p) => [p.id, p.port, p.name, p.role]));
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
      instructions: () =>
        `This server is the VS Code window "${workspaceName()}"` +
        (self?.role ? `, whose role is "${self.role}"${self.roleDescription ? ` (${self.roleDescription})` : ''}` : '') +
        '. Paths are relative to its workspace. Use list_instances (it shows the role of every window) and call_instance to reach other open VS Code windows. ' +
        "To hand a whole job to another window's own agent, run its start_agent_task tool through call_instance, then its get_agent_tasks tool with waitSeconds to collect the result.",
      getTools: (scope) => {
        const all = createTools({ registry: reg, tasks, self: () => self! });
        return scope === 'hub' ? all.filter((t) => HUB_TOOLS.has(t.name)) : all;
      },
      log: (m) => log.warn(m),
    });
    const port = await server.listen(vscode.workspace.getConfiguration('mcpBridge').get<number>('port', 0));
    publish(port);
    log.info(`Serving "${workspaceName()}" (id ${id}) at ${instanceUrl(self!)}`);
    refresh();
    peersChanged.fire();
  };

  let detecting = false;
  const runDetection = async (model: vscode.LanguageModelChat): Promise<WindowRole> => {
    const taken = peers().flatMap((p) => (p.role ? [p.role] : []));
    const detected = await detectRole(model, taken);
    await context.workspaceState.update(AUTO_ROLE_KEY, detected);
    if (self) publish(self.port);
    refresh();
    log.info(`Detected role "${detected.role}" with ${model.name}: ${detected.description}`);
    return detected;
  };

  /** Deduces the role once per workspace when the user has not set one. Never prompts for model access by itself. */
  const autoDetect = async () => {
    const config = vscode.workspace.getConfiguration('mcpBridge');
    if (detecting || !config.get<boolean>('autoDetectRole', true) || config.get<string>('role', '').trim()) return;
    if (!vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.length || context.workspaceState.get(AUTO_ROLE_KEY)) return;
    detecting = true;
    try {
      const model = await pickModel();
      if (!model) return;
      if (context.languageModelAccessInformation.canSendRequest(model)) {
        await runDetection(model);
      } else if (!context.globalState.get(OFFERED_KEY)) {
        await context.globalState.update(OFFERED_KEY, true);
        void vscode.window
          .showInformationMessage('MCP Bridge can ask your language model what each window is for, so other windows can pick the right one.', 'Detect role')
          .then((choice) => choice && vscode.commands.executeCommand('mcpBridge.detectRole'));
      }
    } catch (err) {
      log.warn(`Could not detect the role of this window: ${(err as Error).message}`);
    } finally {
      detecting = false;
    }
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
      if (e.affectsConfiguration('mcpBridge.role') || e.affectsConfiguration('mcpBridge.roleDescription')) {
        if (self) publish(self.port);
        refresh();
      }
      if (e.affectsConfiguration('mcpBridge.role') || e.affectsConfiguration('mcpBridge.autoDetectRole')) void autoDetect();
      if (e.affectsConfiguration('mcpBridge')) peersChanged.fire();
    }),
    vscode.commands.registerCommand('mcpBridge.restart', () => start()),
    vscode.commands.registerCommand('mcpBridge.showLog', () => log.show()),
    vscode.commands.registerCommand('mcpBridge.detectRole', async () => {
      try {
        const detected = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'MCP Bridge: working out the role of this window…' }, async () => {
          const model = await pickModel();
          if (!model) throw new Error('no language model is available. Install and sign in to GitHub Copilot Chat.');
          return runDetection(model);
        });
        const overridden = vscode.workspace.getConfiguration('mcpBridge').get<string>('role', '').trim();
        const choice = await vscode.window.showInformationMessage(
          `MCP Bridge role: ${detected.role} — ${detected.description}` + (overridden ? ` (the mcpBridge.role setting "${overridden}" still takes precedence)` : ''),
          'Edit…',
        );
        if (choice) await vscode.commands.executeCommand('mcpBridge.setRole');
      } catch (err) {
        void vscode.window.showErrorMessage(`MCP Bridge could not detect the role: ${(err as Error).message}`);
      }
    }),
    vscode.commands.registerCommand('mcpBridge.setRole', async () => {
      const config = vscode.workspace.getConfiguration('mcpBridge');
      const role = await vscode.window.showInputBox({
        title: 'MCP Bridge — role of this window (1/2)',
        prompt: 'Short name other windows can address this one by, e.g. frontend, backend, prod-logs. Leave empty to clear.',
        value: currentRole().role,
      });
      if (role === undefined) return;
      const description = await vscode.window.showInputBox({
        title: 'MCP Bridge — role of this window (2/2)',
        prompt: 'What this window is for and what an agent can find or do here.',
        placeHolder: 'e.g. Order service (Spring Boot). Owns the REST API and the database migrations.',
        value: currentRole().description,
      });
      if (description === undefined) return;
      const target = vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
      await config.update('role', role.trim() || undefined, target);
      await config.update('roleDescription', description.trim() || undefined, target);
    }),
    vscode.commands.registerCommand('mcpBridge.showInstances', async () => {
      const items: (vscode.QuickPickItem & { action?: string })[] = [
        { label: `$(circle-filled) ${self!.name}`, description: `this window${self!.role ? ` · ${self!.role}` : ''} · port ${self!.port}`, detail: self!.workspaceFolders.join(', ') },
        ...peers().map((p) => ({ label: `$(window) ${p.name}`, description: `${p.role ? `${p.role} · ` : ''}id ${p.id} · port ${p.port}`, detail: p.workspaceFolders.join(', ') })),
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        { label: '$(tag) Set the role of this window…', action: 'mcpBridge.setRole' },
        { label: '$(sparkle) Detect the role of this window with the language model', action: 'mcpBridge.detectRole' },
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

  // Copilot usually registers its models after this extension has started.
  if (typeof vscode.lm?.onDidChangeChatModels === 'function') context.subscriptions.push(vscode.lm.onDidChangeChatModels(() => void autoDetect()));
  context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => void autoDetect()));
  void autoDetect();

  // Makes the other windows show up as MCP servers in this window's chat/agent mode.
  if (typeof vscode.lm?.registerMcpServerDefinitionProvider === 'function') {
    context.subscriptions.push(
      vscode.lm.registerMcpServerDefinitionProvider('mcpBridge.peers', {
        onDidChangeMcpServerDefinitions: peersChanged.event,
        provideMcpServerDefinitions: () => {
          if (!vscode.workspace.getConfiguration('mcpBridge').get<boolean>('exposePeersToChat', true)) return [];
          const list = peers();
          const labels = peerLabels(list);
          const definitions = list.map(
            (p) =>
              // The version changes with every peer restart so VS Code re-reads its tool list.
              new vscode.McpHttpServerDefinition(labels.get(p.id)!, vscode.Uri.parse(instanceUrl(p)), { Authorization: `Bearer ${p.token}` }, `${version}+${p.id}`),
          );
          if (self) {
            // This window's own coordination tools; the version follows the enabled tools so the list is re-read when settings change.
            const hub = createHash('sha1').update(server?.toolNames('hub').join(',') ?? '').digest('hex').slice(0, 8);
            definitions.unshift(
              new vscode.McpHttpServerDefinition(HUB_LABEL, vscode.Uri.parse(`${instanceUrl(self)}?scope=hub`), { Authorization: `Bearer ${token}` }, `${version}+${id}+${self.port}+${hub}`),
            );
          }
          return definitions;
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
