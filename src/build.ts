import { spawn } from "node:child_process";

export interface BuildResult { ran: boolean; exitCode: number; outputTail: string; }

const TAIL_CHARS = 4000;

export function runBuild(command: string | undefined, cwd: string): Promise<BuildResult> {
  if (!command) return Promise.resolve({ ran: false, exitCode: 0, outputTail: "" });

  return new Promise((resolve) => {
    // shell:true so a full command string ("npm run build") is interpreted correctly.
    // stdio piped — build output must never reach the proxy's stdout.
    const child = spawn(command, { cwd, shell: true, stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    const onData = (d: Buffer) => {
      buf += d.toString();
      if (buf.length > TAIL_CHARS) buf = buf.slice(-TAIL_CHARS);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (err) => resolve({ ran: true, exitCode: 1, outputTail: String(err) }));
    child.on("close", (code) => resolve({ ran: true, exitCode: code ?? 1, outputTail: buf }));
  });
}
