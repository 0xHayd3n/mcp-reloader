import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ServerCapabilities, Implementation, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ReloaderConfig } from "./config.js";

export class BackendManager {
  private cfg: ReloaderConfig;
  private _client!: Client;
  private _transport!: StdioClientTransport;
  private _tools: Tool[] = [];
  private _caps: ServerCapabilities | undefined;
  private _info: Implementation = { name: "backend", version: "0.0.0" };

  // Notification handlers installed by the proxy; re-applied on every (re)connect.
  onBackendNotification?: (n: unknown) => Promise<void>;

  constructor(cfg: ReloaderConfig) { this.cfg = cfg; }

  get client(): Client { return this._client; }
  get tools(): Tool[] { return this._tools; }
  get toolNames(): string[] { return this._tools.map((t) => t.name); }
  get capabilities(): ServerCapabilities | undefined { return this._caps; }
  get serverInfo(): Implementation { return this._info; }

  async start(): Promise<void> { await this.connect(); }

  async restart(): Promise<void> {
    await this.stop();
    try {
      await this.connect();
    } catch (err) {
      // retry once for a transient startup failure; surface the first error to
      // stderr so a genuine misconfiguration isn't masked when the retry then works.
      process.stderr.write(`[mcp-reloader] backend start failed, retrying once: ${String(err)}\n`);
      await this.stop();
      await this.connect();
    }
  }

  private async connect(): Promise<void> {
    const env: Record<string, string> = { ...getDefaultEnvironment() };
    for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;

    this._transport = new StdioClientTransport({
      command: this.cfg.backendCommand,
      args: this.cfg.backendArgs,
      cwd: this.cfg.cwd,
      env,
      stderr: "pipe",
    });

    this._client = new Client({ name: "mcp-reloader", version: "0.1.0" });
    if (this.onBackendNotification) this._client.fallbackNotificationHandler = this.onBackendNotification;

    await this._client.connect(this._transport);

    // Forward backend stderr to ours (never stdout).
    this._transport.stderr?.on("data", (d: Buffer) => process.stderr.write(d));

    this._caps = this._client.getServerCapabilities();
    this._info = this._client.getServerVersion() ?? this._info;
    const res = await this._client.listTools();
    this._tools = res.tools;
  }

  private async stop(): Promise<void> {
    try { await this._client?.close(); } catch { /* already gone */ }
  }
}
