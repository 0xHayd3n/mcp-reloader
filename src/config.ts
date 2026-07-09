export interface ReloaderConfig {
  build?: string;
  cwd: string;
  toolName: string;
  backendCommand: string;
  backendArgs: string[];
}

export function parseConfig(argv: string[]): ReloaderConfig {
  const sep = argv.indexOf("--");
  if (sep === -1) {
    throw new Error('Missing "--" separator. Usage: mcp-reloader [flags] -- <backend-cmd> [args...]');
  }
  const flags = argv.slice(0, sep);
  const backend = argv.slice(sep + 1);
  if (backend.length === 0) {
    throw new Error('No backend command after "--". Usage: mcp-reloader [flags] -- <backend-cmd> [args...]');
  }

  const cfg: ReloaderConfig = {
    cwd: process.cwd(),
    toolName: "reload",
    backendCommand: backend[0],
    backendArgs: backend.slice(1),
  };

  const requireValue = (flag: string, value: string | undefined): string => {
    // A missing value, or one that is itself a flag, means the operator forgot
    // the value — fail loudly rather than silently swallowing the next token.
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Flag "${flag}" requires a value`);
    }
    return value;
  };

  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    const value = flags[i + 1];
    switch (flag) {
      case "--build": cfg.build = requireValue(flag, value); i++; break;
      case "--cwd": cfg.cwd = requireValue(flag, value); i++; break;
      case "--tool-name": cfg.toolName = requireValue(flag, value); i++; break;
      default: throw new Error(`Unknown flag: ${flag}`);
    }
  }
  return cfg;
}
