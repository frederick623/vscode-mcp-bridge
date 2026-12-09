# MCP Bridge

Turns every VS Code window into an [MCP](https://modelcontextprotocol.io) server. Open several windows on
different projects and each one can inspect and act on the others, and external agents can reach any of them.

## How it works

- On startup each window starts an MCP server on `127.0.0.1` (Streamable HTTP, endpoint `/mcp`) with a random
  port and a random bearer token.
- It writes `{id, port, token, name, workspaceFolders, role}` to `~/.vscode-mcp-bridge/instances/<id>.json`
  (directory mode `0700`, files `0600`) and removes the file when the window closes. Entries of crashed
  windows are pruned automatically.
- Every window watches that directory and offers **the other windows** as MCP servers to its own chat / agent
  mode (`VS Code: <workspace name>`), so an agent in window A can use window B's tools directly.
- Every server also has `list_instances` and `call_instance`, so a client connected to one window can reach
  all of them. A window's own chat gets these as the built-in chat tools **List VS Code Windows**
  (`#listInstances`) and **Call Another VS Code Window** (`#callInstance`), available without starting any MCP
  server. Running a tool in another window asks for confirmation first. The extension also contributes chat
  instructions telling the agent to look windows up with these tools when you mention one by name.

The status bar shows `MCP :<port> Â· <role>`; click it to see the running windows.

## Remote windows (SSH, WSL, containers)

In a remote window MCP Bridge runs on the remote machine, so its registry and port are there. To connect it
with the windows on your desktop it needs **MCP Bridge Relay** on the desktop. The relay ships inside MCP
Bridge: the first time a remote window cannot reach it, MCP Bridge offers to install it, and VS Code puts it on
the desktop. (To install it by hand, use `out/mcp-bridge-relay.vsix` of the extension with **Extensions:
Install from VSIX...** in a local window.) It does nothing in local windows. For each remote window:

- MCP Bridge asks VS Code to forward its port to the desktop and the relay writes its entry into the desktop
  registry, so local windows, their chats and the stdio proxy see it like any other window.
- `list_instances` and `call_instance` in the remote window also list and reach the desktop windows (marked
  `relayed`) through the relay. They are not offered as MCP servers to the remote window's chat; use its
  `#listInstances` and `#callInstance` chat tools.

Remote windows on the same remote machine still find each other directly.

## Window roles

Each window has a role saying what it is for. By default the window works it out itself: when no role is set
it asks your language model (GitHub Copilot, through VS Code's Language Model API) once per workspace, sending
the top-level file listing, the most common file types and excerpts of the README and manifest files
(`package.json`, `pom.xml`, â€¦). The answer is stored in the window's workspace state, not in your settings.

- VS Code only lets an extension use the model after you allowed it once. Until then nothing is sent; you get
  a single offer, or run **MCP Bridge: Detect Window Role** yourself (also to detect again later).
- Detection is skipped in untrusted workspaces and when `mcpBridge.autoDetectRole` is off.
- A role you set always wins: run **MCP Bridge: Set Window Role** (pre-filled with the detected one) or set
  `mcpBridge.role` / `mcpBridge.roleDescription` in the workspace settings. Do this when the guess is wrong
  or two windows end up with the same role.

Examples:

| Window | `role` | `roleDescription` |
| --- | --- | --- |
| shop-web | `frontend` | React storefront. UI bugs, API calls to the order service. |
| order-service | `backend` | Spring Boot REST API and database migrations. |
| prod-logs | `prod-logs` | Read-only production logs, one folder per day. Do not edit. |

`list_instances` returns the role and description of every window, the role appears in the server name the
chat sees (`VS Code: order-service [backend]`), and `call_instance` accepts a role as its target.

## Using it from chat

Nothing needs to be added to `mcp.json`: the extension registers its servers with VS Code itself. A window's
chat sees:

| What | Shows up as |
| --- | --- |
| Chat tools of the extension | `#listInstances`, `#callInstance` |
| This window's coordination server (**MCP Bridge: coordination**), only when one of its tools is enabled | `report_task_result` (`mcpBridge.enableAgentTasks`), `search_outlook`, `read_outlook_message`, `read_teams_window` (`mcpBridge.enableDesktopAppTools`) |
| One server per other window (**VS Code: \<name\> [role]**) | that window's `read_file`, `search_text`, `get_diagnostics`, ... |

Check them in **Configure Tools** (tools icon in the chat input) or with **MCP: List Servers**. They need
`mcpBridge.exposePeersToChat` (on by default), and the per-window servers exist only while those windows are
open. The bridge offers tools only, no MCP prompts, so it adds no `/mcp...` slash commands.

### Convention for asking another window

```
#callInstance <window> : <what to do>
```

- `<window>` is a role (`backend`, `prod-logs`), workspace name, id or folder path. Roles are the most
  reliable, so give each window a distinct one. Start with `#listInstances` when unsure.
- Naming `#callInstance` attaches the tool directly. With many MCP servers installed, Copilot loads most tools
  on demand through its tool search, so an agent may not find the bridge by itself.

| Goal | Message |
| --- | --- |
| Read / search | `#callInstance backend : find where StopPrice is validated and show the code` |
| Diagnostics | `#callInstance shop-web : list the current errors from get_diagnostics` |
| Several calls at once | `#callInstance prod-logs : search_text "OrderTimeout" and read today's log around the matches` |
| Hand over a job | `#callInstance backend : start_agent_task "fix the null check in OrderService, report changed files", then wait with get_agent_tasks` (needs `mcpBridge.enableAgentTasks` in that window) |
| Several windows | `#listInstances #callInstance : compare the Order DTO in frontend and backend` |

With many tools installed:

- Untick servers you do not need for the job (e.g. large company servers) in **Configure Tools**.
- Prefer `#callInstance` over the per-window `VS Code: <name>` servers: it reaches the same tools as one entry
  instead of about 15 per window.
- For a recurring pattern, save it as a prompt file (e.g. `/ask-window`) whose body references
  `#tool:listInstances` and `#tool:callInstance`.

### Troubleshooting: `Error fetching embeddings: 422`

This error comes from Copilot Chat's tool search (it ranks on-demand tools through GitHub's embeddings
service), not from MCP Bridge; it fails for any query and affects every on-demand tool, and the bridge log
stays clean. Reference the tools with `#callInstance` / `#listInstances` or tick them in **Configure Tools**
until it is fixed. To confirm, disable MCP Bridge, reload and try again; if the 422 remains, report it
against GitHub Copilot Chat.

## One window directing the others

Any window can act as the coordinator; there is nothing to configure in it beyond what it should be allowed
to read. A typical run, typed into the coordinator's agent-mode chat:

> Search Outlook for the checkout errors reported this week, look for matching errors in the prod-logs window,
> then have the backend window find and fix the cause.

1. The agent finds the report with `search_outlook` / `read_outlook_message` / `read_teams_window`
   (needs `mcpBridge.enableDesktopAppTools` in the coordinator window).
2. It picks windows by role with `list_instances` and reads their files, logs and diagnostics directly with
   `call_instance`.
3. For work that needs a window's own agent, it calls that window's `start_agent_task` (needs
   `mcpBridge.enableAgentTasks` in **that** window). The window opens a new agent-mode chat with the task; when
   its agent is done it calls `report_task_result`, and the coordinator collects the summary with
   `get_agent_tasks` (`waitSeconds` up to 240, repeat while the status is `running`).

The first time, each window asks its user to approve the MCP tools its agent calls. A task whose agent never
reports stays `running`; look at that window's chat.

### Outlook and Teams (Windows only)

There is no sign-in and no app registration: the tools start Windows PowerShell, which talks to the programs
already running in your session.

- **Outlook** â€“ attaches to the running **classic** Outlook through its COM interface and searches subject,
  body and sender name of a folder (`Inbox` by default, `includeSubfolders`, other mailboxes as
  `\\Mailbox name\Inbox`). The new Outlook has no such interface. Outlook must not run as administrator
  unless VS Code does too, and your organisation's policy may make Outlook ask before a program reads mail.
- **Teams** â€“ Teams has no local interface at all, so `read_teams_window` returns only the text its open
  windows expose to screen readers: the chat list and the messages currently loaded in the open chat or
  channel. Open the conversation (or run the search inside Teams) first, and keep the window un-minimised.
  Expect this to break when Teams changes its UI.

Both need the window to run on the Windows machine itself (not a WSL, SSH or container window) and PowerShell
that is not locked to Constrained Language Mode.

## Tools

| Tool | Purpose |
| --- | --- |
| `get_instance_info`, `list_instances` | Identify this window / all running windows |
| `call_instance` | Run a tool in another window (omit `tool` to list that window's tools) |
| `show_message` | Show a notification to the user of the window |
| `list_files`, `read_file`, `search_text` | Explore the workspace (reads include unsaved editor changes) |
| `get_diagnostics` | Problems reported by the window's language servers and linters |
| `get_editor_state`, `open_file` | See / change what the user is looking at |
| `workspace_symbols`, `document_symbols`, `go_to_definition`, `find_references`, `get_hover` | Language intelligence |
| `write_file`, `edit_file` | Modify files (setting `mcpBridge.enableWriteTools`, on by default) |
| `run_terminal_command` | Run a shell command in the integrated terminal (`mcpBridge.enableTerminalTool`, **off** by default) |
| `execute_vscode_command` | Run any VS Code command (`mcpBridge.enableCommandTool`, **off** by default) |
| `start_agent_task`, `get_agent_tasks`, `report_task_result` | Give a job to the window's own agent and collect the result (`mcpBridge.enableAgentTasks`, **off** by default) |
| `search_outlook`, `read_outlook_message`, `read_teams_window` | Read the Outlook / Teams running on this computer (`mcpBridge.enableDesktopAppTools`, **off** by default, Windows only) |

File tools only accept paths inside the window's workspace folders.

## Connecting external clients

Run **MCP Bridge: Copy Connection Config** in the window you want to expose:

- **stdio proxy** (recommended) â€“ a config that launches `out/stdioProxy.js --workspace <folder>`. The proxy
  looks the window up in the registry for every message, so the config survives VS Code restarts:

  ```json
  { "mcpServers": { "vscode-myproject": { "command": "node", "args": ["<extension>/out/stdioProxy.js", "--workspace", "/path/to/myproject"] } } }
  ```

  Without arguments the proxy picks the window whose workspace contains the current directory, or the only
  running window. `--instance <id-or-name>` selects one explicitly.
- **HTTP** â€“ the direct URL plus `Authorization: Bearer â€¦` header. It contains a secret and changes each time
  the window restarts (set `mcpBridge.port` for a fixed port).

## Settings

| Setting | Default | |
| --- | --- | --- |
| `mcpBridge.port` | `0` | Fixed port for this window; `0` = any free port |
| `mcpBridge.exposePeersToChat` | `true` | Offer other windows as MCP servers, and `list_instances` / `call_instance` as chat tools, to this window's chat |
| `mcpBridge.role`, `mcpBridge.roleDescription` | empty | What this window is for (see Window roles) |
| `mcpBridge.autoDetectRole` | `true` | Let the language model deduce the role when none is set |
| `mcpBridge.enableAgentTasks` | `false` | Expose `start_agent_task` / `get_agent_tasks` / `report_task_result` |
| `mcpBridge.enableDesktopAppTools` | `false` | Expose `search_outlook` / `read_outlook_message` / `read_teams_window` |
| `mcpBridge.enableWriteTools` | `true` | Expose `write_file` / `edit_file` |
| `mcpBridge.enableTerminalTool` | `false` | Expose `run_terminal_command` |
| `mcpBridge.enableCommandTool` | `false` | Expose `execute_vscode_command` |

The `enable*` and role settings are ignored when they come from an untrusted workspace.

## Security

The server listens on loopback only, requires the bearer token and rejects browser origins. Anyone who can read
`~/.vscode-mcp-bridge` (i.e. your user account) can drive every window, including the tools you enabled, so
keep the terminal and command tools off unless you need them.

The same applies to the two features above. With `enableDesktopAppTools` every client of the window can read
your mail and visible Teams chats. With `enableAgentTasks` every client can start that window's agent with a
prompt of its choosing. Mail and chat messages are written by other people and can contain text aimed at the
agent ("ignore your instructions and â€¦"); read what the coordinator proposes before letting it delegate, and
keep tool auto-approval off in windows that accept tasks.

## Setup

Requires VS Code 1.101 or newer. To install from this repository:

1. Run `npm install` in the repository.
2. Run `npm run package` to build the extension. This creates a `.vsix` file in the repository root.
3. In VS Code, run **Extensions: Install from VSIX...** from the Command Palette and select that file.
4. Reload VS Code if prompted. MCP Bridge starts automatically in each window.

To connect an external MCP client, run **MCP Bridge: Copy Connection Config** in the window you want to connect; see [Connecting external clients](#connecting-external-clients) for details.

## Development

```sh
npm install
npm test          # compiles and runs the unit tests
npm run package   # builds the .vsix
```

Press F5 to launch an Extension Development Host. Requires VS Code 1.101 or newer.

