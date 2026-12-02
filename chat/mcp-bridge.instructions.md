---
name: MCP Bridge
description: Other open VS Code windows (instances, workspaces, projects, MCP instances) are reachable through the MCP Bridge tools.
applyTo: '**'
---
The MCP Bridge extension connects this VS Code window with the other VS Code windows running on this machine.

- When the user mentions another VS Code window, instance, workspace, project, host or "MCP instance/server" by name (for example "the mag_int instance" or "the backend MCP") that is not one of your tool groups, call the `mcpBridge_listInstances` tool before answering. Window names, roles and workspace folders are listed there, and they are not MCP tool groups of their own.
- Never answer that another window or instance cannot be seen without calling `mcpBridge_listInstances` first.
- To read files, search, get diagnostics or run other tools in one of those windows, use `mcpBridge_callInstance` (call it with only `instance` to list the tools that window offers).
