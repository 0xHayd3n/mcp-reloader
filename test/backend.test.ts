import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { BackendManager } from "../src/backend.js";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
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

  it("restart() retries once and logs to stderr when the first spawn fails", async () => {
    mgr = makeMgr();
    await mgr.start();                         // clean initial connect (no marker)
    const marker = join(dir, "fail-once");
    writeFileSync(marker, "1");                // arm a one-shot failure for the NEXT spawn
    process.env.FAKE_FAIL_ONCE = marker;
    const writes: string[] = [];               // capture here — mockRestore() clears errSpy.mock.calls
    // Intercepts ALL stderr during restart() (incl. any forwarded backend stderr);
    // harmless here because the fail-once fixture exits before emitting any.
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: any) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      await mgr.restart();                     // 1st connect crashes+consumes marker, retry succeeds
    } finally {
      errSpy.mockRestore();
      delete process.env.FAKE_FAIL_ONCE;
    }
    expect(mgr.toolNames).toContain("echo");   // recovered on the retry
    expect(existsSync(marker)).toBe(false);    // the failing spawn consumed the marker (proves retry ran)
    expect(writes.join("")).toMatch(/retry/i); // the swallowed first error was surfaced to stderr
  });
});
