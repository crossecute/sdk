import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toHex } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ArchiveClients, EvidenceArchive, statusFromConfig } from "../src/index.js";
import { runCli } from "./cli.js";
import { chainId, guard } from "./evidenceVector.js";

const hash = (n: bigint) => toHex(n, { size: 32 });
const segment = (fromBlock: bigint, toBlock: bigint) =>
  ({ fromBlock, toBlock, toBlockHash: hash(toBlock), logs: [], approvals: [] });

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "crossecute-status-")); });
afterEach(() => rm(directory, { recursive: true, force: true }));

const config = (extra: object = {}) => ({
  directory, chainId: String(chainId), guard, guardFromBlock: "5", rpcEnv: "STATUS_RPC_URL", ...extra,
});
async function archiveOf(...ranges: [bigint, bigint][]) {
  const archive = await EvidenceArchive.create(directory, { chainId, guard, fromBlock: 5n });
  for (const [from, to] of ranges) await archive.append(segment(from, to));
}
const chain = (finalized: bigint, served = chainId) => ((env: string) => {
  if (env !== "STATUS_RPC_URL") throw new Error(`unexpected variable ${env}`);
  return { getChainId: async () => Number(served), getBlock: async () => ({ number: finalized }) };
}) as unknown as ArchiveClients;

async function snapshot(): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  const walk = async (dir: string, prefix: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(join(dir, entry.name), `${prefix}${entry.name}/`);
      else found[`${prefix}${entry.name}`] = await readFile(join(dir, entry.name), "utf8");
    }
  };
  await walk(directory, "");
  return found;
}

describe("archive status", () => {
  it("reports the cursor, first block and segments of a populated archive, and the lag behind finalized", async () => {
    await archiveOf([5n, 9n], [10n, 20n]);
    const identity = { chainId: String(chainId), guard, firstBlock: "5", cursor: "20", segments: 2 };
    await expect(statusFromConfig(config(), chain(35n))).resolves.toEqual({ ...identity, finalizedBlock: "35", lag: "15" });
    await expect(statusFromConfig(config(), chain(20n))).resolves.toMatchObject({ lag: "0" });
    // Finalized is behind the cursor only on an RPC that moved back; the lag is never negative.
    await expect(statusFromConfig(config(), chain(12n))).resolves.toMatchObject({ lag: "0" });
  });

  it("measures an empty archive from its first block, so one never synced counts as behind", async () => {
    await EvidenceArchive.create(directory, { chainId, guard, fromBlock: 5n });
    const identity = { chainId: String(chainId), guard, firstBlock: "5", segments: 0 };
    const status = await statusFromConfig(config(), chain(24n));
    expect(status).toEqual({ ...identity, finalizedBlock: "24", lag: "20" });
    expect(status).not.toHaveProperty("cursor");
    await expect(statusFromConfig(config(), chain(5n))).resolves.toMatchObject({ lag: "1" });
    // Nothing is due while the first block is not finalized, as `sync` reports.
    await expect(statusFromConfig(config(), chain(4n))).resolves.toMatchObject({ lag: "0" });
    await expect(statusFromConfig(config(), chain(24n), { maxLag: 19n })).rejects.toThrow("20 blocks behind finalized block 24");
    await expect(statusFromConfig(config(), chain(24n), { maxLag: 20n })).resolves.toMatchObject({ lag: "20" });
    await expect(statusFromConfig(config(), chain(24n), { maxLag: 19n })).rejects.toThrow("it holds no blocks");
  });

  it("fails only when the lag is larger than --max-lag", async () => {
    await archiveOf([5n, 20n]);
    await expect(statusFromConfig(config(), chain(30n), { maxLag: 10n })).resolves.toMatchObject({ lag: "10" });
    await expect(statusFromConfig(config(), chain(31n), { maxLag: 10n }))
      .rejects.toThrow("11 blocks behind finalized block 31, more than --max-lag 10: it ends at block 20");
    await expect(statusFromConfig(config(), chain(20n), { maxLag: 0n })).resolves.toMatchObject({ lag: "0" });
    await expect(statusFromConfig(config(), chain(21n), { maxLag: 0n })).rejects.toThrow("1 blocks behind");
  });

  it("reports the archive alone without an RPC, and refuses --max-lag it cannot check", async () => {
    await archiveOf([5n, 9n]);
    const status = await statusFromConfig(config(), undefined);
    expect(status).toEqual({ chainId: String(chainId), guard, firstBlock: "5", cursor: "9", segments: 1 });
    await expect(statusFromConfig(config(), undefined, { maxLag: 100n })).rejects.toThrow("--max-lag needs STATUS_RPC_URL to be set");
  });

  it("refuses another chain, a missing or damaged archive and a malformed config", async () => {
    await archiveOf([5n, 9n]);
    await expect(statusFromConfig(config(), chain(9n, 1n))).rejects.toThrow("the RPC serves chain 1, not 10");
    await expect(statusFromConfig(config({ chainId: "1" }), undefined)).rejects.toThrow("no archive of guard");
    await expect(statusFromConfig(config({ directory: join(directory, "absent") }), undefined)).rejects.toThrow("no archive of guard");
    await expect(statusFromConfig(config({ rpcEnv: "lower" }), undefined)).rejects.toThrow("invalid environment variable name");
    await expect(statusFromConfig({ ...config(), extra: 1 }, undefined)).rejects.toThrow();
    await expect(statusFromConfig({ directory }, undefined)).rejects.toThrow();
    const file = join(directory, String(chainId), guard.toLowerCase(), "segments", "5.json");
    await writeFile(file, (await readFile(file, "utf8")).slice(0, -3));
    await expect(statusFromConfig(config(), undefined)).rejects.toThrow("corrupt archive file");
  });

  it("writes nothing", async () => {
    await archiveOf([5n, 9n]);
    const before = await snapshot();
    await statusFromConfig(config(), chain(30n));
    expect(await snapshot()).toEqual(before);
    await rm(directory, { recursive: true });
    await expect(statusFromConfig(config(), undefined)).rejects.toThrow();
    await expect(readdir(directory)).rejects.toThrow("ENOENT");
  });
});

describe("crossecute archive status", () => {
  async function configFile(extra: object = {}) {
    const path = join(directory, "config.json");
    await writeFile(path, JSON.stringify(config(extra)));
    return path;
  }

  it("prints JSON on stdout alone, and says on stderr that the lag was not checked", async () => {
    await archiveOf([5n, 9n]);
    const run = await runCli(["archive", "status", await configFile()], { STATUS_RPC_URL: undefined });
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ chainId: String(chainId), guard, firstBlock: "5", cursor: "9", segments: 1 });
    expect(run.stderr).toBe("lag not checked: set STATUS_RPC_URL to check it");
  });

  it("exits 1 with the error on stderr and nothing on stdout", async () => {
    await archiveOf([5n, 9n]);
    const path = await configFile();
    for (const args of [["--max-lag", "5"], ["--max-lag", "-1"], ["--max-lag"], ["--max-lag", "5", "6"], ["--offline"], ["extra"]]) {
      const run = await runCli(["archive", "status", path, ...args], { STATUS_RPC_URL: undefined });
      expect(run).toMatchObject({ status: 1, stdout: "" });
      expect(run.stderr).not.toBe("");
    }
    const unchecked = await runCli(["archive", "status", path, "--max-lag", "5"], { STATUS_RPC_URL: undefined });
    expect(unchecked.stderr).toBe("--max-lag needs STATUS_RPC_URL to be set");
    expect((await runCli(["archive", "status", path, "--max-lag", "-1"], { STATUS_RPC_URL: undefined })).stderr)
      .toBe("--max-lag: not a decimal string");
    const wrong = await runCli(["archive", "status", await configFile({ chainId: "1" })], { STATUS_RPC_URL: undefined });
    expect(wrong).toMatchObject({ status: 1, stdout: "" });
    expect(wrong.stderr).toContain("no archive of guard");
    const missing = await runCli(["archive", "status", join(directory, "nope.json")]);
    expect(missing).toMatchObject({ status: 1, stdout: "" });
  });
});
