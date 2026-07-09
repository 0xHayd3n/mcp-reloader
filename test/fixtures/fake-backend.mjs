// Tiny stdio MCP server whose tool set depends on a toggle file, so a "rebuild"
// (which flips the file) makes new tools appear on the next spawn — mirroring a real
// code change picked up across a restart.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync, existsSync, unlinkSync, writeFileSync } from "node:fs";
import { z } from "zod";

// One-shot crash: if FAKE_FAIL_ONCE points at an existing marker file, consume it
// and exit before connecting — the next spawn (marker gone) starts normally. Lets a
// test exercise BackendManager.restart()'s retry-once path.
const failOncePath = process.env.FAKE_FAIL_ONCE;
if (failOncePath && existsSync(failOncePath)) {
  unlinkSync(failOncePath);
  process.exit(1);
}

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

// Emits two progress notifications (when the caller supplied a progressToken)
// then returns — exercises the proxy's progress relay.
server.registerTool("slow", { description: "emits progress then returns", inputSchema: {} },
  async (_args, extra2) => {
    const token = extra2?._meta?.progressToken;
    if (token !== undefined) {
      await extra2.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: 1, total: 2 } });
      await extra2.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: 2, total: 2 } });
    }
    return { content: [{ type: "text", text: "done" }] };
  });

// A static resource — exercises the proxy's generic fallbackRequestHandler for a
// non-tools capability (resources/list + resources/read).
server.registerResource("greeting", "test://greeting", { description: "a canned greeting" },
  async (uri) => ({ contents: [{ uri: uri.href, text: "hello from backend" }] }));

// Waits until its request is cancelled, then writes FAKE_CANCEL_MARKER — lets a test
// prove a client-side abort propagates all the way THROUGH the proxy to the backend.
server.registerTool("hang", { description: "waits until cancelled", inputSchema: {} },
  async (_args, extra4) => {
    const marker = process.env.FAKE_CANCEL_MARKER;
    const signal = extra4?.signal;
    await new Promise((resolve) => {
      const done = () => {
        if (signal?.aborted && marker) { try { writeFileSync(marker, "1"); } catch {} }
        resolve(undefined);
      };
      if (signal?.aborted) return done();
      signal?.addEventListener("abort", done, { once: true });
      setTimeout(done, 4000); // safety net so a mis-wired test can't hang the suite
    });
    return { content: [{ type: "text", text: "done" }] };
  });

await server.connect(new StdioServerTransport());
