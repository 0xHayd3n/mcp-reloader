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
