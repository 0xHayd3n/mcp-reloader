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
