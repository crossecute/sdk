import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { type AttestedProducer, FORGE_ATTEST_COMMIT, FORGE_ATTEST_REPO, requireConfigProducer } from "./forgeAttest.js";

const run = promisify(execFile);

/** Runs `attest.sh --json` from a Forge Attest checkout and returns its verdict. The report streams to stderr. */
export async function runForgeAttest(checkout: string, config: string): Promise<unknown> {
  const child = spawn("bash", [join(checkout, "attest.sh"), "--config", resolve(config), "--json"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const chunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  const code = await new Promise<number | null>((done, fail) => {
    child.on("error", fail);
    child.on("close", done);
  });
  let verdict: unknown;
  try {
    verdict = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error(`Forge Attest exited with status ${code} and no verdict`);
  }
  // attest.sh exits 0 exactly when the verdict attests.
  const attested = typeof verdict === "object" && verdict !== null && (verdict as { attested?: unknown }).attested === true;
  if (attested !== (code === 0)) throw new Error(`Forge Attest exited with status ${code}, which disagrees with its verdict`);
  return verdict;
}

/**
 * Refuses a config that names another producer before fetching Forge Attest or running anything, then
 * runs the pinned Forge Attest on it. The config is read once, so the checked text is the one run.
 */
export async function attestPinned(config: string, producer: AttestedProducer): Promise<unknown> {
  const dir = await mkdtemp(join(tmpdir(), "crossecute-attest-config-"));
  try {
    const text = await readFile(config, "utf8");
    requireConfigProducer(text, producer);
    const copy = join(dir, "attest.toml");
    await writeFile(copy, text);
    return await withForgeAttest((checkout) => runForgeAttest(checkout, copy));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Calls `use` with a fresh checkout of `FORGE_ATTEST_COMMIT`, removed afterwards. Needs git and network access. */
export async function withForgeAttest<T>(use: (checkout: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "crossecute-forge-attest-"));
  try {
    await run("git", ["-C", dir, "init", "-q"]);
    await run("git", ["-C", dir, "fetch", "-q", "--depth", "1", FORGE_ATTEST_REPO, FORGE_ATTEST_COMMIT]);
    await run("git", ["-C", dir, "checkout", "-q", "FETCH_HEAD"]);
    const { stdout } = await run("git", ["-C", dir, "rev-parse", "HEAD"]);
    if (stdout.trim() !== FORGE_ATTEST_COMMIT) throw new Error(`fetched Forge Attest ${stdout.trim()}, not ${FORGE_ATTEST_COMMIT}`);
    return await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
