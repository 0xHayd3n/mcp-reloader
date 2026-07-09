import { describe, it, expect } from "vitest";
import { parseConfig } from "../src/config.js";

describe("parseConfig", () => {
  it("parses flags before -- and backend command after --", () => {
    const cfg = parseConfig([
      "--build", "npm run build",
      "--cwd", "D:\\Coding\\Crabby",
      "--", "node", "dist/index.js",
    ]);
    expect(cfg.build).toBe("npm run build");
    expect(cfg.cwd).toBe("D:\\Coding\\Crabby");
    expect(cfg.toolName).toBe("reload");
    expect(cfg.backendCommand).toBe("node");
    expect(cfg.backendArgs).toEqual(["dist/index.js"]);
  });

  it("defaults cwd to process.cwd() and toolName to reload", () => {
    const cfg = parseConfig(["--", "node", "server.js"]);
    expect(cfg.cwd).toBe(process.cwd());
    expect(cfg.toolName).toBe("reload");
    expect(cfg.build).toBeUndefined();
  });

  it("honors --tool-name", () => {
    const cfg = parseConfig(["--tool-name", "hot_reload", "--", "node", "s.js"]);
    expect(cfg.toolName).toBe("hot_reload");
  });

  it("throws when no backend command follows --", () => {
    expect(() => parseConfig(["--build", "x", "--"])).toThrow(/backend command/i);
  });

  it("throws when -- is missing entirely", () => {
    expect(() => parseConfig(["--build", "x"])).toThrow(/--/);
  });

  it("throws when a flag is missing its value", () => {
    expect(() => parseConfig(["--build", "--", "node", "s.js"])).toThrow(/requires a value/i);
  });

  it("throws when a flag's value is itself another flag (silent-consumption guard)", () => {
    // --cwd would otherwise silently swallow "--tool-name" as its value
    expect(() => parseConfig(["--cwd", "--tool-name", "x", "--", "node", "s.js"])).toThrow(/requires a value/i);
  });
});
