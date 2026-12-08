---
name: MCP Bridge
description: Other open VS Code windows (instances, workspaces, projects, MCP instances) are reachable through the MCP Bridge tools.
applyTo: '**'
---
The MCP Bridge extension connects this VS Code window with the other VS Code windows running on this machine.

- When the user mentions another VS Code window, instance, workspace, project, host or "MCP instance/server" by name (for example "the mag_int instance" or "the backend MCP") that is not one of your tool groups, call the `mcpBridge_listInstances` tool before answering. Window names, roles and workspace folders are listed there, and they are not MCP tool groups of their own.
- Never answer that another window or instance cannot be seen without calling `mcpBridge_listInstances` first.
- To read files, search, get diagnostics or run other tools in one of those windows, use `mcpBridge_callInstance`. Every window offers read_file, list_files, search_text, get_diagnostics, workspace_symbols, find_references and go_to_definition, so there is no need to list its tools first for those.
- Keep round trips few: put independent searches and file reads for the same window into one `mcpBridge_callInstance` call with `calls` (up to 20, run in parallel), give search_text a `contextLines` value (e.g. 5) to see the code around each match, and read whole relevant sections rather than a few lines at a time.
- For open-ended investigations in another window ("how does X work there?"), prefer handing the job to that window's own agent with its start_agent_task tool when it offers one.
