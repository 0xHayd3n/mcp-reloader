import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BackendManager } from "../src/backend.js";
import { wireProxy, mergeCapabilities } from "../src/proxy.js";
import type { ReloaderConfig } from "../src/config.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-backend.mjs", import.meta.url));
let dir: string, toggle: string, backend: BackendManager, client: Client, server: Server;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "reloader-int-")); toggle = join(dir, "toggle"); });
afterEach(async () => {
  try { await client?.close(); } catch {}
  // The test client and the backend are two independent transports (in-memory vs
  // stdio) — closing the outer client does not propagate to the spawned backend
  // process. Close it explicitly or its child process (and the temp cwd it holds
  // open on Windows) leaks past the test.
  try { await backend?.client.close(); } catch {}
  rmSync(dir, { recursive: true, force: true });
});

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

  it("throws at wire-up if the injected tool name collides with a backend tool", async () => {
    process.env.FAKE_TOGGLE = toggle;
    const cfg: ReloaderConfig = {
      cwd: dir, toolName: "echo", // collides with the fixture's real "echo" tool
      backendCommand: process.execPath, backendArgs: [FAKE],
    };
    backend = new BackendManager(cfg);
    await backend.start();
    server = new Server({ name: "x", version: "1.0.0" },
      { capabilities: mergeCapabilities(backend.capabilities) });
    // wireProxy throws synchronously; the spawned backend is cleaned up by afterEach
    // via the module-level `backend` binding assigned above — keep that assignment
    // before this line or the child process leaks.
    expect(() => wireProxy(server, backend, cfg)).toThrow(/already exposes a tool named/i);
  });

  it("relays progress notifications from a forwarded tool call", async () => {
    const c = await boot();
    const progress: Array<{ progress: number; total?: number }> = [];
    await c.callTool({ name: "slow", arguments: {} }, undefined, {
      onprogress: (p) => { progress.push(p as any); },
    });
    // Progress is relayed out-of-band from the result, so the final notification can
    // race the result — assert the relay works with an intact payload, not an exact count.
    expect(progress.length).toBeGreaterThanOrEqual(1);
    expect(progress.some((p) => p.total === 2)).toBe(true);
  });

  it("forwards resources/list and resources/read to the backend (fallbackRequestHandler)", async () => {
    const c = await boot();
    const list = await c.listResources();
    expect(list.resources.map((r) => r.uri)).toContain("test://greeting");
    const read = await c.readResource({ uri: "test://greeting" });
    expect((read.contents[0] as any).text).toBe("hello from backend");
  });

  it("propagates a client-side cancellation through to the backend", async () => {
    const cancelMarker = join(dir, "cancelled");
    process.env.FAKE_CANCEL_MARKER = cancelMarker; // must be set before boot() spawns the backend
    try {
      const c = await boot();
      const ac = new AbortController();
      const call = c.callTool({ name: "hang", arguments: {} }, undefined, { signal: ac.signal });
      await new Promise((r) => setTimeout(r, 200)); // let the call reach the backend tool
      ac.abort();
      await expect(call).rejects.toThrow();          // the client observes its own cancellation
      // the abort reached the spawned backend: its tool's signal fired and wrote the marker
      await vi.waitFor(() => { expect(existsSync(cancelMarker)).toBe(true); }, { timeout: 3000 });
    } finally {
      delete process.env.FAKE_CANCEL_MARKER;
    }
  });
});
