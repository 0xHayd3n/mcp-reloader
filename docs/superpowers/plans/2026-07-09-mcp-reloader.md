# mcp-reloader Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A standalone stdio MCP proxy that Claude can call to rebuild-and-restart a wrapped MCP server live, with no human `/mcp` restart.

**Architecture:** A long-lived low-level SDK `Server` (toward Claude Code) fronts an SDK `Client` + `StdioClientTransport` (toward the real backend, spawned as a child). It forwards all MCP traffic transparently, injects one `reload` tool, and on reload runs the build → re-spawns the backend → emits `tools/list_changed` so new schemas go live. The proxy process never dies, so Claude Code never needs to reconnect.

**Tech Stack:** Node ≥18, TypeScript (NodeNext ESM), `@modelcontextprotocol/sdk` ^1.29.0, vitest. No other runtime dependencies.

## Global Constraints

- Node ESM + TypeScript, `module`/`moduleResolution` = `NodeNext`, `target` ES2022.
- Runtime dependency is **`@modelcontextprotocol/sdk` ^1.29.0 only** — no `tree-kill`, no `execa`. (Backend kill is handled by `StdioClientTransport.close()`.)
- **stdout is the JSON-RPC channel.** Nothing but MCP protocol bytes may be written to `process.stdout`. All logging and all build-command output go to `process.stderr`.
- **The backend command MUST be a direct executable** (e.g. `node dist/index.js`), not an `npm`/shell wrapper. `StdioClientTransport.close()` terminates only its direct child; a shell wrapper would orphan the real server. Documented in the README.
- The backend child **inherits the reloader's full environment** (so wrapping a real server needs no extra env wiring).
- Injected tool name defaults to `reload`; overridable via `--tool-name`. Surfaces to Claude Code as `mcp__<serverkey>__reload`.
- SDK import specifiers (verified against 1.29.0):
  - `@modelcontextprotocol/sdk/server/index.js` → `Server`
  - `@modelcontextprotocol/sdk/server/stdio.js` → `StdioServerTransport`
  - `@modelcontextprotocol/sdk/client/index.js` → `Client`
  - `@modelcontextprotocol/sdk/client/stdio.js` → `StdioClientTransport`, `getDefaultEnvironment`
  - `@modelcontextprotocol/sdk/types.js` → `ListToolsRequestSchema`, `CallToolRequestSchema`, `CallToolResultSchema`, `ResultSchema`
  - `@modelcontextprotocol/sdk/inMemory.js` → `InMemoryTransport`

## File Structure

```
mcp-reloader/
  package.json            # bin: mcp-reloader -> dist/index.js; scripts build/test
  tsconfig.json
  vitest.config.ts
  README.md               # adoption + the ~/.claude.json snippet
  src/
    config.ts             # parseConfig(argv) -> ReloaderConfig
    build.ts              # runBuild(command, cwd) -> BuildResult   (off-channel capture)
    backend.ts            # BackendManager: spawn/connect/kill/respawn the real server
    reload.ts             # runReload(...) -> ReloadResult
    proxy.ts              # wireProxy(server, backend, cfg): handlers + forwarding + reload tool
    index.ts              # entry: compose everything, connect stdio
  test/
    config.test.ts
    build.test.ts
    backend.test.ts
    proxy.integration.test.ts   # in-memory client <-> Server <-> fake stdio backend
    e2e.test.ts                 # real stdio: spawn built reloader as subprocess
    fixtures/
      fake-backend.mjs          # tiny stdio MCP server; tool set toggled by a file
```

---

### Task 1: Scaffold + CLI config parser

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `src/config.ts`, `test/config.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface ReloaderConfig {
    build?: string;          // pre-reload command, e.g. "npm run build"
    cwd: string;             // cwd for build + backend; default process.cwd()
    toolName: string;        // default "reload"
    backendCommand: string;  // e.g. "node"
    backendArgs: string[];   // e.g. ["D:\\Coding\\Crabby\\dist\\index.js"]
  }
  export function parseConfig(argv: string[]): ReloaderConfig;
  ```

- [ ] **Step 1: Create `package.json`**

```json
{
  "name": "mcp-reloader",
  "version": "0.1.0",
  "description": "Hot-reload supervisor for stdio MCP servers — lets an agent rebuild-and-restart a wrapped MCP server live.",
  "license": "MIT",
  "type": "module",
  "bin": { "mcp-reloader": "dist/index.js" },
  "files": ["dist", "README.md"],
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "test": "vitest run",
    "test:watch": "vitest"
  },
  "engines": { "node": ">=18" },
  "dependencies": { "@modelcontextprotocol/sdk": "^1.29.0" },
  "devDependencies": { "typescript": "^5.5.0", "vitest": "^2.0.0", "@types/node": "^20.0.0" }
}
```

- [ ] **Step 2: Create `tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "outDir": "dist",
    "rootDir": "src",
    "strict": true,
    "declaration": false,
    "sourceMap": false,
    "skipLibCheck": true,
    "esModuleInterop": true
  },
  "include": ["src"]
}
```

- [ ] **Step 3: Create `vitest.config.ts`**

```ts
import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["test/**/*.test.ts"], testTimeout: 20000 } });
```

- [ ] **Step 4: Install deps**

Run: `npm install`
Expected: `node_modules` populated, no errors.

- [ ] **Step 5: Write the failing test** — `test/config.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { parseConfig } from "../src/config.js";

describe("parseConfig", () => {
  it("parses flags before -- and backend command after --", () => {
    const cfg = parseConfig([
      "--build", "npm run build",
      "--cwd", "D:\\Coding\\Crabby",
      "--", "node", "dist/index.js",
    ]);
    expect(cfg.build).toBe("npm run build");
    expect(cfg.cwd).toBe("D:\\Coding\\Crabby");
    expect(cfg.toolName).toBe("reload");
    expect(cfg.backendCommand).toBe("node");
    expect(cfg.backendArgs).toEqual(["dist/index.js"]);
  });

  it("defaults cwd to process.cwd() and toolName to reload", () => {
    const cfg = parseConfig(["--", "node", "server.js"]);
    expect(cfg.cwd).toBe(process.cwd());
    expect(cfg.toolName).toBe("reload");
    expect(cfg.build).toBeUndefined();
  });

  it("honors --tool-name", () => {
    const cfg = parseConfig(["--tool-name", "hot_reload", "--", "node", "s.js"]);
    expect(cfg.toolName).toBe("hot_reload");
  });

  it("throws when no backend command follows --", () => {
    expect(() => parseConfig(["--build", "x", "--"])).toThrow(/backend command/i);
  });

  it("throws when -- is missing entirely", () => {
    expect(() => parseConfig(["--build", "x"])).toThrow(/--/);
  });
});
```

- [ ] **Step 6: Run test to verify it fails**

Run: `npx vitest run test/config.test.ts`
Expected: FAIL — `parseConfig` not found / module missing.

- [ ] **Step 7: Implement `src/config.ts`**

```ts
export interface ReloaderConfig {
  build?: string;
  cwd: string;
  toolName: string;
  backendCommand: string;
  backendArgs: string[];
}

export function parseConfig(argv: string[]): ReloaderConfig {
  const sep = argv.indexOf("--");
  if (sep === -1) {
    throw new Error('Missing "--" separator. Usage: mcp-reloader [flags] -- <backend-cmd> [args...]');
  }
  const flags = argv.slice(0, sep);
  const backend = argv.slice(sep + 1);
  if (backend.length === 0) {
    throw new Error('No backend command after "--". Usage: mcp-reloader [flags] -- <backend-cmd> [args...]');
  }

  const cfg: ReloaderConfig = {
    cwd: process.cwd(),
    toolName: "reload",
    backendCommand: backend[0],
    backendArgs: backend.slice(1),
  };

  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    const value = flags[i + 1];
    switch (flag) {
      case "--build": cfg.build = value; i++; break;
      case "--cwd": cfg.cwd = value; i++; break;
      case "--tool-name": cfg.toolName = value; i++; break;
      default: throw new Error(`Unknown flag: ${flag}`);
    }
  }
  return cfg;
}
```

- [ ] **Step 8: Run test to verify it passes**

Run: `npx vitest run test/config.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 9: Commit**

```bash
git add package.json tsconfig.json vitest.config.ts src/config.ts test/config.test.ts package-lock.json
git commit -m "feat(config): CLI arg parser + project scaffold"
```

---

### Task 2: Build runner (off-channel capture)

**Files:**
- Create: `src/build.ts`, `test/build.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface BuildResult { ran: boolean; exitCode: number; outputTail: string; }
  export function runBuild(command: string | undefined, cwd: string): Promise<BuildResult>;
  ```
  - `command === undefined` → `{ ran: false, exitCode: 0, outputTail: "" }`.
  - Captures merged stdout+stderr; `outputTail` is the last ~4000 chars. **Never** writes to `process.stdout`.

- [ ] **Step 1: Write the failing test** — `test/build.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { runBuild } from "../src/build.js";

describe("runBuild", () => {
  it("returns ran:false when no command", async () => {
    const r = await runBuild(undefined, process.cwd());
    expect(r).toEqual({ ran: false, exitCode: 0, outputTail: "" });
  });

  it("runs a successful command and captures output", async () => {
    const r = await runBuild(`node -e "console.log('built ok')"`, process.cwd());
    expect(r.ran).toBe(true);
    expect(r.exitCode).toBe(0);
    expect(r.outputTail).toContain("built ok");
  });

  it("reports a non-zero exit code and captures stderr", async () => {
    const r = await runBuild(`node -e "console.error('boom'); process.exit(3)"`, process.cwd());
    expect(r.ran).toBe(true);
    expect(r.exitCode).toBe(3);
    expect(r.outputTail).toContain("boom");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/build.test.ts`
Expected: FAIL — `runBuild` not found.

- [ ] **Step 3: Implement `src/build.ts`**

```ts
import { spawn } from "node:child_process";

export interface BuildResult { ran: boolean; exitCode: number; outputTail: string; }

const TAIL_CHARS = 4000;

export function runBuild(command: string | undefined, cwd: string): Promise<BuildResult> {
  if (!command) return Promise.resolve({ ran: false, exitCode: 0, outputTail: "" });

  return new Promise((resolve) => {
    // shell:true so a full command string ("npm run build") is interpreted correctly.
    // stdio piped — build output must never reach the proxy's stdout.
    const child = spawn(command, { cwd, shell: true, stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    const onData = (d: Buffer) => {
      buf += d.toString();
      if (buf.length > TAIL_CHARS) buf = buf.slice(-TAIL_CHARS);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (err) => resolve({ ran: true, exitCode: 1, outputTail: String(err) }));
    child.on("close", (code) => resolve({ ran: true, exitCode: code ?? 1, outputTail: buf }));
  });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/build.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/build.ts test/build.test.ts
git commit -m "feat(build): off-channel build-command runner"
```

---

### Task 3: Backend manager

**Files:**
- Create: `src/backend.ts`, `test/backend.test.ts`, `test/fixtures/fake-backend.mjs`

**Interfaces:**
- Consumes: `ReloaderConfig` (Task 1).
- Produces:
  ```ts
  import { Client } from "@modelcontextprotocol/sdk/client/index.js";
  import type { ServerCapabilities, Implementation, Tool } from "@modelcontextprotocol/sdk/types.js";

  export class BackendManager {
    constructor(cfg: ReloaderConfig);
    get client(): Client;              // valid after start(); replaced by restart()
    get tools(): Tool[];               // cached tool list from the latest connect
    get toolNames(): string[];
    get capabilities(): ServerCapabilities | undefined;
    get serverInfo(): Implementation;  // { name, version } mirrored from the backend
    start(): Promise<void>;            // spawn + connect + cache tools; throws on failure
    restart(): Promise<void>;          // close old, spawn new, connect, re-cache; retry once
  }
  ```

- [ ] **Step 1: Write the fake backend fixture** — `test/fixtures/fake-backend.mjs`

```js
// Tiny stdio MCP server whose tool set depends on a toggle file, so a "rebuild"
// (which flips the file) makes new tools appear on the next spawn — mirroring a real
// code change picked up across a restart.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync } from "node:fs";
import { z } from "zod";

const togglePath = process.env.FAKE_TOGGLE;
let extra = false;
try { extra = togglePath ? readFileSync(togglePath, "utf8").trim() === "1" : false; } catch {}

const server = new McpServer({ name: "fake-backend", version: "9.9.9" });

server.registerTool("echo", { description: "echo text", inputSchema: { text: z.string() } },
  async ({ text }) => ({ content: [{ type: "text", text }] }));

if (extra) {
  server.registerTool("extra_tool", { description: "only present when toggled", inputSchema: {} },
    async () => ({ content: [{ type: "text", text: "extra" }] }));
}

await server.connect(new StdioServerTransport());
```

- [ ] **Step 2: Write the failing test** — `test/backend.test.ts`

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { BackendManager } from "../src/backend.js";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FAKE = fileURLToPath(new URL("./fixtures/fake-backend.mjs", import.meta.url));

let dir: string, toggle: string, mgr: BackendManager;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "reloader-"));
  toggle = join(dir, "toggle");
});
afterEach(async () => { await mgr?.["stop"]?.(); rmSync(dir, { recursive: true, force: true }); });

function makeMgr() {
  process.env.FAKE_TOGGLE = toggle;
  return new BackendManager({
    cwd: dir, toolName: "reload",
    backendCommand: process.execPath, backendArgs: [FAKE],
  });
}

describe("BackendManager", () => {
  it("start() connects and caches the backend tool list", async () => {
    mgr = makeMgr();
    await mgr.start();
    expect(mgr.toolNames).toContain("echo");
    expect(mgr.toolNames).not.toContain("extra_tool");
    expect(mgr.serverInfo.name).toBe("fake-backend");
  });

  it("restart() re-spawns and picks up a changed tool set", async () => {
    mgr = makeMgr();
    await mgr.start();
    expect(mgr.toolNames).not.toContain("extra_tool");
    writeFileSync(toggle, "1");        // simulate a rebuild changing the code
    await mgr.restart();
    expect(mgr.toolNames).toContain("extra_tool");
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run test/backend.test.ts`
Expected: FAIL — `BackendManager` not found.

- [ ] **Step 4: Implement `src/backend.ts`**

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ServerCapabilities, Implementation, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ReloaderConfig } from "./config.js";

export class BackendManager {
  private cfg: ReloaderConfig;
  private _client!: Client;
  private _transport!: StdioClientTransport;
  private _tools: Tool[] = [];
  private _caps: ServerCapabilities | undefined;
  private _info: Implementation = { name: "backend", version: "0.0.0" };

  // Notification handlers installed by the proxy; re-applied on every (re)connect.
  onBackendNotification?: (n: unknown) => Promise<void>;

  constructor(cfg: ReloaderConfig) { this.cfg = cfg; }

  get client(): Client { return this._client; }
  get tools(): Tool[] { return this._tools; }
  get toolNames(): string[] { return this._tools.map((t) => t.name); }
  get capabilities(): ServerCapabilities | undefined { return this._caps; }
  get serverInfo(): Implementation { return this._info; }

  async start(): Promise<void> { await this.connect(); }

  async restart(): Promise<void> {
    await this.stop();
    try {
      await this.connect();
    } catch (err) {
      // retry once for a transient startup failure
      await this.stop();
      await this.connect();
    }
  }

  private async connect(): Promise<void> {
    const env: Record<string, string> = { ...getDefaultEnvironment() };
    for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;

    this._transport = new StdioClientTransport({
      command: this.cfg.backendCommand,
      args: this.cfg.backendArgs,
      cwd: this.cfg.cwd,
      env,
      stderr: "pipe",
    });

    this._client = new Client({ name: "mcp-reloader", version: "0.1.0" });
    if (this.onBackendNotification) this._client.fallbackNotificationHandler = this.onBackendNotification;

    await this._client.connect(this._transport);

    // Forward backend stderr to ours (never stdout).
    this._transport.stderr?.on("data", (d: Buffer) => process.stderr.write(d));

    this._caps = this._client.getServerCapabilities();
    this._info = this._client.getServerVersion() ?? this._info;
    const res = await this._client.listTools();
    this._tools = res.tools;
  }

  private async stop(): Promise<void> {
    try { await this._client?.close(); } catch { /* already gone */ }
  }
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run test/backend.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 6: Commit**

```bash
git add src/backend.ts test/backend.test.ts test/fixtures/fake-backend.mjs
git commit -m "feat(backend): spawn/connect/restart manager over StdioClientTransport"
```

---

### Task 4: Proxy wiring + reload tool

**Files:**
- Create: `src/reload.ts`, `src/proxy.ts`, `test/proxy.integration.test.ts`

**Interfaces:**
- Consumes: `BackendManager` (Task 3), `runBuild` (Task 2), `ReloaderConfig` (Task 1).
- Produces:
  ```ts
  import { Server } from "@modelcontextprotocol/sdk/server/index.js";

  export interface ReloadResult {
    ok: boolean;
    build: { ran: boolean; exitCode: number; outputTail: string };
    backend: { restarted: boolean; toolCount: number };
    toolsAdded: string[];
    toolsRemoved: string[];
  }
  export function runReload(server: Server, backend: BackendManager, cfg: ReloaderConfig): Promise<ReloadResult>;

  export function mergeCapabilities(backendCaps: ServerCapabilities | undefined): ServerCapabilities;
  export function wireProxy(server: Server, backend: BackendManager, cfg: ReloaderConfig): void;
  ```

- [ ] **Step 1: Implement `src/reload.ts`**

```ts
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { BackendManager } from "./backend.js";
import type { ReloaderConfig } from "./config.js";
import { runBuild } from "./build.js";

export interface ReloadResult {
  ok: boolean;
  build: { ran: boolean; exitCode: number; outputTail: string };
  backend: { restarted: boolean; toolCount: number };
  toolsAdded: string[];
  toolsRemoved: string[];
}

export async function runReload(
  server: Server,
  backend: BackendManager,
  cfg: ReloaderConfig,
): Promise<ReloadResult> {
  const before = new Set(backend.toolNames);

  const build = await runBuild(cfg.build, cfg.cwd);
  if (build.exitCode !== 0) {
    // Safety: a broken build leaves the current backend running untouched.
    return {
      ok: false,
      build,
      backend: { restarted: false, toolCount: backend.toolNames.length },
      toolsAdded: [],
      toolsRemoved: [],
    };
  }

  await backend.restart();
  const after = new Set(backend.toolNames);
  await server.sendToolListChanged();

  return {
    ok: true,
    build,
    backend: { restarted: true, toolCount: after.size },
    toolsAdded: [...after].filter((n) => !before.has(n)),
    toolsRemoved: [...before].filter((n) => !after.has(n)),
  };
}
```

- [ ] **Step 2: Implement `src/proxy.ts`**

```ts
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  CallToolResultSchema,
  ResultSchema,
  type ServerCapabilities,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { BackendManager } from "./backend.js";
import type { ReloaderConfig } from "./config.js";
import { runReload } from "./reload.js";

export function mergeCapabilities(backendCaps: ServerCapabilities | undefined): ServerCapabilities {
  const caps: ServerCapabilities = { ...(backendCaps ?? {}) };
  caps.tools = { ...(caps.tools ?? {}), listChanged: true }; // we must be able to push updates
  return caps;
}

export function wireProxy(server: Server, backend: BackendManager, cfg: ReloaderConfig): void {
  // Collision guard: the injected tool name must not shadow a real backend tool.
  if (backend.toolNames.includes(cfg.toolName)) {
    throw new Error(
      `Backend already exposes a tool named "${cfg.toolName}". Pass --tool-name <other> to the reloader.`,
    );
  }

  const reloadTool: Tool = {
    name: cfg.toolName,
    description:
      `Rebuild and restart the wrapped MCP server (${cfg.backendCommand} ${cfg.backendArgs.join(" ")}). ` +
      `Runs the configured build, re-spawns the backend, and hot-swaps its tools. ` +
      `A failed build leaves the current server running.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  };

  // tools/list: backend tools + the injected reload tool.
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...backend.tools, reloadTool],
  }));

  // tools/call: intercept reload; forward everything else (with progress + cancellation).
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    if (request.params.name === cfg.toolName) {
      const result = await runReload(server, backend, cfg);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        isError: !result.ok,
      };
    }
    const progressToken = extra._meta?.progressToken;
    return backend.client.callTool(request.params, CallToolResultSchema, {
      signal: extra.signal, // propagates Claude Code cancellation to the backend
      onprogress:
        progressToken === undefined
          ? undefined
          : (p) => {
              void extra.sendNotification({
                method: "notifications/progress",
                params: { progressToken, ...p },
              });
            },
    });
  });

  // Any other request (resources/*, prompts/*, completion/*, logging/setLevel, ...)
  // forwarded raw to the backend. Only reachable for capabilities we advertised.
  server.fallbackRequestHandler = async (req, extra) =>
    backend.client.request({ method: req.method, params: req.params }, ResultSchema, {
      signal: extra.signal,
    });

  // client -> backend notifications (cancellation, etc.).
  server.fallbackNotificationHandler = async (n) => {
    await backend.client.notification(n as any);
  };

  // backend -> client notifications (backend's own list_changed, logging, resource updates).
  backend.onBackendNotification = async (n) => {
    await server.notification(n as any);
  };
}
```

- [ ] **Step 3: Write the failing integration test** — `test/proxy.integration.test.ts`

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BackendManager } from "../src/backend.js";
import { wireProxy, mergeCapabilities } from "../src/proxy.js";
import type { ReloaderConfig } from "../src/config.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-backend.mjs", import.meta.url));
let dir: string, toggle: string, backend: BackendManager, client: Client, server: Server;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "reloader-int-")); toggle = join(dir, "toggle"); });
afterEach(async () => { try { await client?.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

async function boot(build?: string): Promise<Client> {
  process.env.FAKE_TOGGLE = toggle;
  const cfg: ReloaderConfig = {
    build, cwd: dir, toolName: "reload",
    backendCommand: process.execPath, backendArgs: [FAKE],
  };
  backend = new BackendManager(cfg);
  await backend.start();
  server = new Server({ name: backend.serverInfo.name, version: backend.serverInfo.version },
    { capabilities: mergeCapabilities(backend.capabilities) });
  wireProxy(server, backend, cfg);
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe("proxy", () => {
  it("lists backend tools plus the reload tool", async () => {
    const c = await boot();
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain("echo");
    expect(names).toContain("reload");
    expect(names).not.toContain("extra_tool");
  });

  it("forwards a backend tool call", async () => {
    const c = await boot();
    const r = await c.callTool({ name: "echo", arguments: { text: "hi" } });
    expect((r.content as any)[0].text).toBe("hi");
  });

  it("reload runs the build, restarts, and hot-swaps tools via list_changed", async () => {
    // build writes the toggle => respawned backend gains extra_tool
    const buildCmd = `node -e "require('fs').writeFileSync(process.env.FAKE_TOGGLE,'1')"`;
    const c = await boot(buildCmd);
    let changed = false;
    c.setNotificationHandler(ToolListChangedNotificationSchema, async () => { changed = true; });
    const res = await c.callTool({ name: "reload", arguments: {} });
    const payload = JSON.parse((res.content as any)[0].text);
    expect(payload.ok).toBe(true);
    expect(payload.toolsAdded).toContain("extra_tool");
    expect(changed).toBe(true);
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain("extra_tool");
  });

  it("a failed build leaves the old backend running", async () => {
    const c = await boot(`node -e "process.exit(1)"`);
    const res = await c.callTool({ name: "reload", arguments: {} });
    const payload = JSON.parse((res.content as any)[0].text);
    expect(payload.ok).toBe(false);
    expect(payload.backend.restarted).toBe(false);
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain("echo"); // still serving
  });
});
```

- [ ] **Step 4: Run test to verify it fails**

Run: `npx vitest run test/proxy.integration.test.ts`
Expected: FAIL — `wireProxy` not found (before Step 1–2 land) or assertions unmet.

- [ ] **Step 5: Make it pass**

Steps 1–2 provide the implementation. Re-run:
Run: `npx vitest run test/proxy.integration.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 6: Commit**

```bash
git add src/reload.ts src/proxy.ts test/proxy.integration.test.ts
git commit -m "feat(proxy): transparent forwarding + injected reload tool + list_changed"
```

---

### Task 5: Entry point + README

**Files:**
- Create: `src/index.ts`, `README.md`, `test/e2e.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces: the `mcp-reloader` executable (`dist/index.js`).

- [ ] **Step 1: Implement `src/index.ts`**

```ts
#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { parseConfig } from "./config.js";
import { BackendManager } from "./backend.js";
import { wireProxy, mergeCapabilities } from "./proxy.js";

async function main(): Promise<void> {
  const cfg = parseConfig(process.argv.slice(2));

  // Connect to the backend FIRST so we know its capabilities before answering
  // Claude Code's initialize (which waits in the stdin pipe until we connect below).
  const backend = new BackendManager(cfg);
  await backend.start();

  const server = new Server(
    { name: backend.serverInfo.name, version: backend.serverInfo.version },
    { capabilities: mergeCapabilities(backend.capabilities) },
  );
  wireProxy(server, backend, cfg);

  await server.connect(new StdioServerTransport());
  process.stderr.write(
    `[mcp-reloader] wrapping "${cfg.backendCommand} ${cfg.backendArgs.join(" ")}"; ` +
      `reload tool = "${cfg.toolName}"\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`[mcp-reloader] fatal: ${err?.stack ?? err}\n`);
  process.exit(1);
});
```

- [ ] **Step 2: Build**

Run: `npm run build`
Expected: `dist/index.js` emitted, exit 0.

- [ ] **Step 3: Write the e2e test** — `test/e2e.test.ts`

```ts
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENTRY = resolve(ROOT, "dist/index.js");
const FAKE = fileURLToPath(new URL("./fixtures/fake-backend.mjs", import.meta.url));

let client: Client, dir: string;
afterEach(async () => { try { await client?.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

describe("e2e (real stdio)", () => {
  beforeAll(() => { if (!existsSync(ENTRY)) throw new Error("run `npm run build` first"); });

  it("Claude-Code-style client sees the reload tool and can reload live", async () => {
    dir = mkdtempSync(join(tmpdir(), "reloader-e2e-"));
    const toggle = join(dir, "toggle");
    const buildCmd = `node -e "require('fs').writeFileSync(process.env.FAKE_TOGGLE,'1')"`;

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [ENTRY, "--build", buildCmd, "--cwd", dir, "--", process.execPath, FAKE],
      env: { ...process.env, FAKE_TOGGLE: toggle } as Record<string, string>,
    });
    client = new Client({ name: "cc-like", version: "1.0.0" });
    let changed = false;
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { changed = true; });
    await client.connect(transport);

    expect((await client.listTools()).tools.map((t) => t.name)).toContain("reload");
    const res = await client.callTool({ name: "reload", arguments: {} });
    expect(JSON.parse((res.content as any)[0].text).ok).toBe(true);
    expect(changed).toBe(true);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("extra_tool");
  });
});
```

- [ ] **Step 4: Run the e2e test**

Run: `npx vitest run test/e2e.test.ts`
Expected: PASS (1 test).

- [ ] **Step 5: Write `README.md`**

````markdown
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

### Flags

- `--build <command>` — command to run before restart (optional).
- `--cwd <dir>` — working directory for the build and the backend.
- `--tool-name <name>` — rename the injected tool (default `reload`).
- `--` — everything after is the backend command + args.
````

- [ ] **Step 6: Commit**

```bash
git add src/index.ts README.md test/e2e.test.ts
git commit -m "feat(entry): compose proxy + e2e over real stdio; docs"
```

---

### Task 6: Full suite + adoption verification

**Files:** none (verification only).

- [ ] **Step 1: Run the full test suite**

Run: `npm test`
Expected: PASS — config (5), build (3), backend (2), proxy integration (4), e2e (1).

- [ ] **Step 2: Typecheck the build output**

Run: `npm run build`
Expected: exit 0, `dist/index.js` present with shebang.

- [ ] **Step 3: Manual smoke against crabby (documented, run by the user)**

1. Edit `~/.claude.json`: change the `crabby` entry to the `npx -y mcp-reloader … -- node …\dist\index.js` form from the README.
2. Restart Claude Code once (to pick up the new launch command).
3. In a session: edit crabby `src`, add a new `scan` action, then call `mcp__crabby__reload`.
4. Expected: reload returns `ok:true` with the new action in `toolsAdded`, and the new action is callable **without** touching the TUI.

- [ ] **Step 4: Final commit (if any doc tweaks from smoke)**

```bash
git add -A && git commit -m "chore: adoption notes from crabby smoke"
```

---

## Self-Review

**Spec coverage:**
- Long-lived proxy + backend child → Tasks 3, 5. ✓
- `reload` tool = build-then-restart, no params → Task 4 (`reload.ts`, CallTool handler). ✓
- Build-fail keeps old backend → Task 4 `runReload` + integration test "a failed build leaves the old backend running". ✓
- `tools/list_changed` emit → Task 4 `runReload` `server.sendToolListChanged()` + tests assert receipt. ✓
- Transparent forwarding (tools/call, progress, cancellation, resources/prompts fallback, notifications both ways) → Task 4 `wireProxy`. ✓
- stdout hygiene → Task 2 (piped capture) + Task 3 (stderr→stderr) + Global Constraints. ✓
- Tool-name collision guard → Task 4 `wireProxy`. ✓
- CLI adoption form → Task 1 parser + Task 5 README. ✓
- Structured evidence output → Task 4 `ReloadResult`. ✓
- Direct-executable backend requirement (spec's tree-kill line, refined) → Global Constraints + README. ✓

**Placeholder scan:** No TBD/TODO; every code step is complete. All SDK symbols used (`Server`, `Client`, `StdioClientTransport`, `getDefaultEnvironment`, `InMemoryTransport.createLinkedPair`, `ListTools`/`CallTool`/`CallToolResult`/`Result`/`ToolListChangedNotification` schemas, `McpServer.registerTool`, `setNotificationHandler`, `fallbackRequestHandler`, `fallbackNotificationHandler`, `sendToolListChanged`) verified present in `@modelcontextprotocol/sdk` 1.29.0.

**Type consistency:** `ReloaderConfig`, `BuildResult`, `ReloadResult`, `BackendManager` members (`client`, `tools`, `toolNames`, `capabilities`, `serverInfo`, `start`, `restart`, `onBackendNotification`) are used consistently across tasks. `mergeCapabilities` / `wireProxy` / `runReload` signatures match their call sites in `index.ts` and the tests.

## Open Implementation Risks (from the spec)

- **Progress forwarding** — relayed via `extra.sendNotification` with the client's `progressToken` (Task 4). Not separately unit-tested here (the fake backend does not emit progress); if crabby relies on progress, add a fixture tool that emits it and assert receipt.
- **`fallbackRequestHandler` result typing** — resources/prompts passthrough parses backend results with the permissive base `ResultSchema`. Fine for transparent forwarding; if a consumer needs strict typing on a forwarded method, add an explicit handler for it. Only exercised for capabilities the backend advertises (crabby is tools-only, so this path is dormant for consumer #1).
