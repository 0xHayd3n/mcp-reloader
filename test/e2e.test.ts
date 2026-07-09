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
