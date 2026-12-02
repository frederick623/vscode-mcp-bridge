import * as path from 'path';
import * as vscode from 'vscode';
import { buildRolePrompt, FolderSummary, isHintFile, parseRoleReply, WindowRole } from './role';

const MAX_FOLDERS = 3;
const MAX_HINT_FILES = 5;
const MAX_HINT_BYTES = 512 * 1024;

async function summarizeFolder(folder: vscode.WorkspaceFolder): Promise<FolderSummary> {
  const listing = await vscode.workspace.fs.readDirectory(folder.uri).then(
    (l) => l,
    () => [] as [string, vscode.FileType][],
  );
  listing.sort(([a], [b]) => a.localeCompare(b));

  const counts = new Map<string, number>();
  const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*'), '**/{node_modules,.git}/**', 2000);
  for (const uri of uris) {
    const ext = path.posix.extname(uri.path).toLowerCase() || '(no extension)';
    counts.set(ext, (counts.get(ext) ?? 0) + 1);
  }

  const files: FolderSummary['files'] = [];
  for (const [name, type] of listing) {
    if (files.length === MAX_HINT_FILES) break;
    if (!(type & vscode.FileType.File) || !isHintFile(name)) continue;
    try {
      const uri = vscode.Uri.joinPath(folder.uri, name);
      if ((await vscode.workspace.fs.stat(uri)).size > MAX_HINT_BYTES) continue;
      const text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
      files.push({ name, excerpt: text.slice(0, /^readme/i.test(name) ? 1500 : 800) });
    } catch {
      // Unreadable; the listing still mentions it.
    }
  }

  return {
    name: folder.name,
    entries: listing.slice(0, 60).map(([name, type]) => (type & vscode.FileType.Directory ? `${name}/` : name)),
    extensions: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 8),
    files,
  };
}

/** A language model the user has, preferring small ones: the question is easy. */
export async function pickModel(): Promise<vscode.LanguageModelChat | undefined> {
  if (typeof vscode.lm?.selectChatModels !== 'function') return undefined;
  const models = await vscode.lm.selectChatModels();
  return models.find((m) => /mini|haiku|flash|nano/i.test(`${m.family} ${m.id}`)) ?? models[0];
}

/** Asks the model what this window's workspace is for. Sends folder listings and excerpts of README/manifest files. */
export async function detectRole(model: vscode.LanguageModelChat, takenRoles: string[]): Promise<WindowRole> {
  const folders = await Promise.all((vscode.workspace.workspaceFolders ?? []).slice(0, MAX_FOLDERS).map(summarizeFolder));
  if (!folders.length) throw new Error('This window has no folder open.');
  const cancel = new vscode.CancellationTokenSource();
  const timer = setTimeout(() => cancel.cancel(), 60_000);
  try {
    const response = await model.sendRequest(
      [vscode.LanguageModelChatMessage.User(buildRolePrompt(folders, takenRoles))],
      { justification: 'MCP Bridge summarises this workspace so other windows know what it is for.' },
      cancel.token,
    );
    let reply = '';
    for await (const chunk of response.text) reply += chunk;
    const role = parseRoleReply(reply);
    if (!role) throw new Error('The language model did not return a usable role.');
    return role;
  } finally {
    clearTimeout(timer);
    cancel.dispose();
  }
}
