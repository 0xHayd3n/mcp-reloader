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
