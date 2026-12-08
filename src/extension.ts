import { createHash, randomBytes } from 'crypto';
import * as vscode from 'vscode';
import { McpHttpServer, toToolResult, validateArgs } from './mcpServer';
import { READ_ONLY_TOOLS, type Relay } from './peerClient';
import { InstanceRecord, PublicInstance, Registry, instanceUrl } from './registry';
import type { WindowRole } from './role';
import { detectRole, pickModel } from './roleDetector';
import { TaskStore } from './tasks';
import { CHAT_TOOLS, createTools, HUB_LABEL, HUB_TOOLS } from './tools';

const AUTO_ROLE_KEY = 'detectedRole';
const OFFERED_KEY = 'roleDetectionOffered';

/** Commands of MCP Bridge Relay, the companion extension that runs on the local machine of remote windows. */
const RELAY_PUBLISH = 'mcpBridgeRelay.publish';
const RELAY_UNPUBLISH = 'mcpBridgeRelay.unpublish';
const RELAY_LIST = 'mcpBridgeRelay.list';
const RELAY_RPC = 'mcpBridgeRelay.rpc';
/** The relay's VSIX, shipped inside this extension so remote windows can install it on the local machine. */
const RELAY_VSIX = 'out/mcp-bridge-relay.vsix';
const RELAY_DECLINED_KEY = 'relayInstallDeclined';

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
    void publishToRelay();
  };

  // A remote (SSH, WSL, container) window runs on another machine than the windows of the user's desktop.
  // MCP Bridge Relay, installed on the desktop, lists it there behind a forwarded port and reaches the
  // desktop windows for it.
  const remote = !!vscode.env.remoteName;
  let forwarded: { port: number; localPort: number } | undefined;
  let relayProblemLogged = false;
  let relayConnected = false;
  let relayOffered = false;
  let relaySync = Promise.resolve();
  const publishToRelay = (): Promise<void> => {
    if (!remote) return relaySync;
    return (relaySync = relaySync.then(async () => {
      const record = self;
      if (!record) return;
      try {
        if (forwarded?.port !== record.port) {
          // Makes VS Code forward the port to the local machine.
          const external = new URL((await vscode.env.asExternalUri(vscode.Uri.parse(`http://127.0.0.1:${record.port}/`))).toString(true));
          if (!['localhost', '127.0.0.1'].includes(external.hostname) || !external.port) {
            throw new Error(`port ${record.port} is exposed as ${external.origin}, not on localhost`);
          }
          forwarded = { port: record.port, localPort: Number(external.port) };
        }
        await vscode.commands.executeCommand(RELAY_PUBLISH, { ...record, port: forwarded.localPort });
        if (relayProblemLogged) log.info('This window is listed on the local machine again.');
        relayProblemLogged = false;
        relayConnected = true;
      } catch (err) {
        relayConnected = false;
        const message = (err as Error).message;
        if (message.includes(RELAY_PUBLISH) && /not found/i.test(message)) void offerRelay();
        if (relayProblemLogged) return;
        relayProblemLogged = true;
        log.info(`This remote window is not listed on the local machine (${message}). Install MCP Bridge Relay locally to connect it with your local windows.`);
      }
    }));
  };
  /** Installs the bundled relay on the local machine once the user agrees; VS Code puts UI extensions there. */
  const offerRelay = async () => {
    if (relayOffered || context.globalState.get(RELAY_DECLINED_KEY)) return;
    relayOffered = true;
    const choice = await vscode.window.showInformationMessage(
      'MCP Bridge: the VS Code windows on your computer cannot see this remote window. Install MCP Bridge Relay on your computer to connect them?',
      'Install',
      "Don't Ask Again",
    );
    if (choice === "Don't Ask Again") await context.globalState.update(RELAY_DECLINED_KEY, true);
    if (choice !== 'Install') return;
    const vsix = vscode.Uri.joinPath(context.extensionUri, RELAY_VSIX);
    try {
      await vscode.commands.executeCommand('workbench.extensions.installExtension', vsix);
      log.info('Installed MCP Bridge Relay on the local machine.');
    } catch (err) {
      log.error(`Could not install MCP Bridge Relay: ${(err as Error).message}`);
      void vscode.window.showErrorMessage(
        `MCP Bridge could not install the relay: ${(err as Error).message}. Copy ${vsix.fsPath} from this remote machine to your computer and install it there with "Extensions: Install from VSIX...".`,
      );
      return;
    }
    await publishToRelay();
    if (relayConnected) return;
    const reload = await vscode.window.showInformationMessage('MCP Bridge Relay is installed. Reload the window to connect it.', 'Reload Window');
    if (reload) await vscode.commands.executeCommand('workbench.action.reloadWindow');
  };
  const relay: Relay | undefined = remote
    ? {
        list: async () => {
          try {
            const list = await vscode.commands.executeCommand<PublicInstance[]>(RELAY_LIST);
            return (list ?? []).map((p) => ({ ...p, pid: 0, token: '', relayed: true }));
          } catch {
            return [];
          }
        },
        rpc: async (target, message, timeoutMs) => vscode.commands.executeCommand(RELAY_RPC, target, message, timeoutMs),
      }
    : undefined;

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
        const all = createTools({ registry: reg, tasks, self: () => self!, relay });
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

  // Native chat tools: usable right away, without the user starting an MCP server first.
  const runChatTool = async (name: string, input: Record<string, unknown>): Promise<vscode.LanguageModelToolResult> => {
    if (!vscode.workspace.getConfiguration('mcpBridge').get<boolean>('exposePeersToChat', true)) {
      throw new Error('MCP Bridge chat tools are disabled by the mcpBridge.exposePeersToChat setting.');
    }
    if (!self) throw new Error('The MCP Bridge server of this window is not running.');
    const tool = createTools({ registry: reg, tasks, self: () => self!, relay }).find((t) => t.name === name)!;
    const args = input ?? {};
    const invalid = validateArgs(tool.inputSchema, args);
    if (invalid) throw new Error(invalid);
    const result = toToolResult(await tool.handler(args));
    const text = result.content.map((c) => (c.type === 'text' ? (c.text ?? '') : JSON.stringify(c))).join('\n');
    if (result.isError) throw new Error(text);
    return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(text)]);
  };
  if (typeof vscode.lm?.registerTool === 'function') {
    for (const [chatName, mcpName] of Object.entries(CHAT_TOOLS)) {
      context.subscriptions.push(
        vscode.lm.registerTool<Record<string, unknown>>(chatName, {
          invoke: (options) => runChatTool(mcpName, options.input),
          prepareInvocation: ({ input }) => {
            if (mcpName !== 'call_instance') return { invocationMessage: 'Listing the running VS Code windows' };
            const target = String(input.instance);
            if (!input.tool && input.calls === undefined) return { invocationMessage: `Listing the tools of VS Code window "${target}"` };
            const calls: { tool?: unknown; arguments?: unknown }[] = Array.isArray(input.calls) ? input.calls : [{ tool: input.tool, arguments: input.arguments }];
            const names = calls.map((c) => String(c?.tool));
            const label = names.length === 1 ? names[0] : `${names.length} tools (${[...new Set(names)].join(', ')})`;
            const invocationMessage = `Running ${label} in VS Code window "${target}"`;
            // Reading needs no confirmation; anything that may write files or run commands there does.
            if (names.every((n) => READ_ONLY_TOOLS.has(n))) return { invocationMessage };
            return {
              invocationMessage,
              confirmationMessages: {
                title: 'Run a tool in another VS Code window?',
                message: new vscode.MarkdownString(
                  `Run in window **${target}**:\n\n\`\`\`json\n${JSON.stringify(input.calls ?? { tool: input.tool, arguments: input.arguments ?? {} }, null, 2)}\n\`\`\``,
                ),
              },
            };
          },
        }),
      );
    }
  }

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
          const hubTools = server?.toolNames('hub') ?? [];
          if (self && hubTools.length) {
            // This window's own coordination tools; the version follows the enabled tools so the list is re-read when settings change.
            const hub = createHash('sha1').update(hubTools.join(',')).digest('hex').slice(0, 8);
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
  if (self) {
    registry?.remove(self.id);
    if (vscode.env.remoteName) await Promise.resolve(vscode.commands.executeCommand(RELAY_UNPUBLISH, self.id)).catch(() => undefined);
  }
  self = undefined;
  await server?.close();
  server = undefined;
}
