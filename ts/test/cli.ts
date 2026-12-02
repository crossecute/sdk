import { vi } from "vitest";

/** Runs `crossecute <args>` in this process with `env` applied (undefined unsets), capturing its output and exit status. */
export async function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  const before = { argv: process.argv, env: { ...process.env } };
  const out: string[] = [], err: string[] = [];
  let status = 0;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  process.argv = ["node", "crossecute", ...args];
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { status = code ?? 0; }) as never);
  const log = vi.spyOn(console, "log").mockImplementation((line: string) => { out.push(String(line)); });
  const error = vi.spyOn(console, "error").mockImplementation((line: string) => { err.push(String(line)); });
  try {
    vi.resetModules();
    await import("../src/cli.js");
  } finally {
    exit.mockRestore(); log.mockRestore(); error.mockRestore();
    process.argv = before.argv;
    for (const key of Object.keys(env)) {
      if (before.env[key] === undefined) delete process.env[key]; else process.env[key] = before.env[key];
    }
  }
  return { status, stdout: out.join("\n"), stderr: err.join("\n") };
}
