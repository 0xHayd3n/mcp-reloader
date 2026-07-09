# mcp-reloader

A hot-reload supervisor for **stdio** MCP servers. It lets an agent (or you)
rebuild-and-restart a wrapped MCP server **live**, without restarting the host
app or manually reconnecting the server.

## Why

Claude Code does not auto-reconnect a stdio MCP server whose process dies, and the
model cannot trigger `/mcp reconnect` itself. But Claude Code *does* honor
`tools/list_changed` live. `mcp-reloader` exploits that: it is a long-lived proxy
the host connects to; it spawns the real server as a child and hot-swaps it on demand.

## Usage

Point your MCP client at `mcp-reloader` instead of the real server. Everything after
`--` is the real (backend) command, which **must be a direct executable** (e.g.
`node dist/index.js`), not an `npm`/shell wrapper.

```jsonc
"crabby": {
  "command": "npx",
  "args": ["-y", "mcp-reloader",
           "--build", "npm run build",
           "--cwd", "D:\\Coding\\Crabby",
           "--", "node", "D:\\Coding\\Crabby\\dist\\index.js"]
}
```

The backend's tools surface unchanged; one extra tool appears: `reload`. Calling it
runs `--build`, re-spawns the backend, and pushes the new tool list. **A failed build
leaves the running server untouched.**

> **Call `reload` when the backend is idle.** A reload tears down and re-spawns the
> backend process, so any tool call still in flight against the old backend will error
> out (the host sees a failed tool call). Reloads are meant for the edit → rebuild →
> re-test loop, not for firing mid-operation.

### Flags

- `--build <command>` — command to run before restart (optional).
- `--cwd <dir>` — working directory for the build and the backend.
- `--tool-name <name>` — rename the injected tool (default `reload`).
- `--` — everything after is the backend command + args.
