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
