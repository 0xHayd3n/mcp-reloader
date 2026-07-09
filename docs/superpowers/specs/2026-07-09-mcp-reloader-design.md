# mcp-reloader — design

- **Date:** 2026-07-09
- **Status:** Approved (design) — pending spec review
- **Repo:** `D:\Coding\mcp-reloader` (standalone; publishable to npm)
- **Stack:** Node + TypeScript + `@modelcontextprotocol/sdk`

## Problem

Iterating on a stdio MCP server (e.g. Crabby) has a manual restart in the loop: edit `src` → `npm run build` → **the user restarts the MCP from the Claude Code TUI** → dogfood. Claude cannot close this loop itself, which stalls every build-and-verify cycle and repeatedly serves stale builds when a "restart" is done without a rebuild.

The goal: a standalone tool that lets **Claude trigger a build-and-reload of an MCP server itself**, with no human step and without restarting the Claude Code CLI.

### Decisive Claude Code facts (verified against current docs)

These three facts force the architecture:

1. **Stdio MCP servers do not auto-reconnect.** If the spawned child process dies mid-session, the connection stays dead until a human runs `/mcp reconnect <server>`. (HTTP/SSE servers reconnect; stdio is explicitly excluded.)
2. **The model cannot trigger a reconnect.** `/mcp reconnect` is strictly a human-in-the-TUI action. There is no CLI flag, signal, control socket, env var, or hook action that reconnects a server programmatically.
3. **Claude Code honors `notifications/tools/list_changed` live.** A connected server can push new tools *and changed input schemas* mid-session; Claude Code re-fetches with no restart and no user action.

Facts 1–2 eliminate every "kill the process and let it come back" or "hook fires a reconnect" approach. Fact 3, combined with a long-lived proxy, is the only viable mechanism.

## Approaches considered

| Approach | Verdict |
|---|---|
| Kill the backend process, rely on Claude Code respawn | ❌ stdio has no auto-reconnect (fact 1) |
| Hook / external CLI triggers `/mcp reconnect` | ❌ no programmatic reconnect exists; model can't invoke it (fact 2) |
| **Long-lived supervisor/proxy + `list_changed`** | ✅ the only approach that works |

## Goals

- Claude can call one tool (`reload`) to make new backend code live, with zero human action.
- A broken build never takes down a working server.
- Generic: wraps any stdio MCP server via config. Crabby is consumer #1, not a special case.
- The reload returns evidence (build result, restart status, tool delta), not a blind "ok".

## Non-goals (v1, YAGNI)

- File-watch / automatic reload — reload is Claude-triggered on demand.
- HTTP/SSE backends — Crabby is stdio.
- Multi-backend fan-out / aggregation.
- Resources/prompts passthrough is included **only** when the backend advertises those capabilities; not built speculatively.

## Architecture

Claude Code connects to the reloader, never to the backend directly. The reloader spawns the backend as its own child and proxies all MCP traffic. The reloader process is long-lived and never restarts, so facts 1–2 never bite.

```
Claude Code  ──stdio──▶  mcp-reloader (long-lived, never dies)
                              │  spawns as child ▼
                              └──stdio──▶  node dist/index.js  (backend, disposable)
```

### Components

1. **Config** — backend command/args/cwd/env plus the optional pre-reload build command. Supplied via CLI args (see Adoption) so the tool is backend-agnostic.
2. **Backend child manager** — spawns / tree-kills / respawns the backend. **Tree-kill is required on Windows**: the build and the node server spawn sub-processes, and a bare signal to the parent orphans them.
3. **Proxy router** — bidirectional JSON-RPC built on the SDK: an SDK `Client` (with `StdioClientTransport`) toward the backend, and an SDK `Server` (with `StdioServerTransport`) toward Claude Code. The SDK owns the handshake, request/response ID-mapping, and notification plumbing.
4. **The `reload` tool** — injected by the proxy; the single button Claude presses.

### What the proxy intercepts vs. forwards

- **`initialize`** — the reloader performs its own initialize with the backend at startup, caches the backend's capabilities, and responds to Claude Code with capabilities that merge the backend's with the injected `reload` tool. Claude Code does not retry initialize, so this must succeed first try.
- **`tools/list`** — return the backend's tools **plus** the `reload` tool appended.
- **`tools/call`** — if the call targets `reload`, handle it locally (never forward); otherwise forward to the backend and return its result.
- **Backend → client notifications** (`tools/list_changed`, `notifications/progress`, logging) — forwarded transparently. Progress must be forwarded or long backend calls appear to hang and can hit the idle timeout.
- **Client → backend cancellation** — forwarded, or the backend never learns a call was cancelled.

## The `reload` tool

### Input

No parameters. `reload` always runs the configured build (if any) then restarts — matching the chosen "build then restart" behavior. Restart-only is a config-time choice (omit `--build`) for wrapping backends that need no build step, not a per-call flag.

### Behavior

1. Run the configured build command (e.g. `npm run build`) in `cwd`, capturing stdout/stderr/exit code **off the MCP channel**. Build output must never reach the proxy's stdout — that stream is the JSON-RPC channel to Claude Code and any stray bytes corrupt it.
2. **If the build fails (non-zero exit) → abort the reload, keep the existing backend alive, and return the build error.** This is the core safety property: a broken build leaves the last-good server running, which is strictly better than today (a manual restart on a bad build yields a dead tool).
3. Build OK → tree-kill the backend, spawn a fresh one, re-run the `initialize` handshake with it, and cache its new tool list.
4. Emit `notifications/tools/list_changed` to Claude Code so new/changed schemas go live.
5. Return structured evidence.

### Output

```jsonc
{
  "ok": true,
  "build": { "ran": true, "exitCode": 0, "outputTail": "…last N lines…" },
  "backend": { "restarted": true, "toolCount": 14 },
  "toolsAdded": ["scan.someNewAction"],
  "toolsRemoved": []
}
```

On build failure: `ok: false`, `backend.restarted: false`, and the build's error tail — the old backend remains connected.

## Configuration & adoption

The reloader is configured entirely through CLI args, so one `~/.claude.json` entry wraps any stdio server. Everything after `--` is the backend command.

```jsonc
// before
"crabby": { "command": "node", "args": ["D:\\Coding\\Crabby\\dist\\index.js"] }

// after
"crabby": {
  "command": "npx",
  "args": ["-y", "mcp-reloader",
           "--build", "npm run build",
           "--cwd", "D:\\Coding\\Crabby",
           "--", "node", "D:\\Coding\\Crabby\\dist\\index.js"]
}
```

Tools still surface as `mcp__crabby__*`; a new `mcp__crabby__reload` appears alongside them.

CLI flags:

- `--build <command>` — pre-reload command (optional; omit for restart-only).
- `--cwd <dir>` — working dir for the build command and the backend.
- `--tool-name <name>` — override the injected tool name (default `reload`).
- `--` — everything after is the backend command + args.

## Error handling & edge cases

- **Build fails** → keep old backend, report error (see safety property above).
- **Backend crashes on respawn** → retry once; if still failing, surface a clear error to Claude and leave the reloader alive (Claude sees the failure rather than a silently dead proxy).
- **In-flight backend calls during reload** — `reload` is expected to be called when idle; any in-flight forwarded calls are terminated by the tree-kill and error out. Documented, not silently swallowed. (v1 does not queue/drain.)
- **stdout hygiene** — build output and backend stderr are captured/forwarded to the reloader's **stderr**, never its stdout.
- **Tool-name collision** — at startup the reloader inspects the backend's tool list; if a backend tool already uses the injected name, it errors and instructs the user to set `--tool-name`.
- **Backend holds external state** (e.g. Crabby's CDP connection to Chrome) — a reload drops it, exactly as a real restart would. Expected and acceptable.

## Testing strategy

- **Unit** — router logic (tool-list merge, `reload` interception, name-collision detection) against a mock backend.
- **Integration** — a tiny fake stdio MCP server as backend + a mock MCP client; assert: initialize passthrough, tool-call forwarding, `reload` emits `list_changed` and a newly-added backend tool becomes visible, and **build-fail preserves the old backend**.
- **Real** — wrap Crabby, edit `src`, call `reload`, confirm a new `scan` action is live without touching the TUI.

## Open implementation risks (resolve during planning)

- **Progress/notification forwarding through the high-level SDK.** Confirm the SDK `Server` can relay arbitrary backend notifications (progress in particular) during a forwarded `tools/call`; if the high-level API abstracts this away, drop to the lower-level transport for the notification path.
- **Resources/prompts passthrough.** Wire only if the backend advertises the capability; verify the SDK exposes the corresponding list/read methods for transparent forwarding.
