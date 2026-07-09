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
