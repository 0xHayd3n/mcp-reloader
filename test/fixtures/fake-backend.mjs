// Tiny stdio MCP server whose tool set depends on a toggle file, so a "rebuild"
// (which flips the file) makes new tools appear on the next spawn — mirroring a real
// code change picked up across a restart.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync, existsSync, unlinkSync } from "node:fs";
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

await server.connect(new StdioServerTransport());
