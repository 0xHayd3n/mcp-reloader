# mcp-reloader

[![npm](https://img.shields.io/npm/v/mcp-reloader.svg)](https://www.npmjs.com/package/mcp-reloader)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

> A hot-reload supervisor for **stdio** MCP servers — rebuild and restart a wrapped MCP server **live** without restarting Claude Code, Cursor, or your MCP host.

```text
MCP Host (Claude Code / Cursor)
        │  long-lived stdio connection
        ▼
  mcp-reloader  ── injects `reload` tool + emits `tools/list_changed`
        │  spawns, rebuilds & hot-swaps child process
        ▼
 Your MCP Server  (e.g. `node dist/index.js`)
```

## Why

Developing MCP servers locally is painful: most MCP hosts do not auto-reconnect a stdio server when its process exits, and an agent cannot run `/mcp reconnect` itself. However, hosts *do* honor `notifications/tools/list_changed` live.

`mcp-reloader` acts as a stable long-lived proxy between your MCP host and the server you are building. When the agent (or you) calls `reload`, it runs your build command, hot-swaps the child process, and notifies the host of the refreshed tool list — **with zero host restarts**. If the build fails, the currently running server stays alive and untouched.

## Usage

Point your MCP client at `mcp-reloader` instead of the real server. Everything after `--` is the real (backend) command, which **must be a direct executable** (e.g. `node dist/index.js`), not an `npm`/shell wrapper.

```jsonc
"my-server": {
  "command": "npx",
  "args": [
    "-y", "mcp-reloader",
    "--build", "npm run build",
    "--cwd", "/path/to/server",
    "--", "node", "dist/index.js"
  ]
}
```

The backend's tools surface unchanged, plus one injected tool: `reload`.

> **Call `reload` when the backend is idle.** A reload tears down and re-spawns the backend process, so any tool call still in flight against the old backend will error out. Reloads are built for the `edit → rebuild → re-test` loop.

## Flags

| Flag | Description |
|---|---|
| `--build <command>` | Command to run before restarting the backend (optional; failed builds abort the swap) |
| `--cwd <dir>` | Working directory for the build and the backend process |
| `--tool-name <name>` | Rename the injected reload tool (default: `reload`) |
| `--` | Separator — everything after is the backend executable and its arguments |

## License

MIT — see [LICENSE](LICENSE).
