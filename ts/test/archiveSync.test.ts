import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Hex, decodeFunctionResult, encodeFunctionData, sliceHex, toHex, zeroHash } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EvidenceArchive, type SyncOptions, crossecuteGuardAbi, syncEvidenceArchive } from "../src/index.js";
import {
  type RecordedCall, type Tamper, chainId, child, guard, lone, recordedClient, replace, topics, v, vector,
} from "./evidenceVector.js";

const approvalSelector = sliceHex(encodeFunctionData({
  abi: crossecuteGuardAbi, functionName: "getApproval", args: [child, zeroHash],
}), 0, 4);
const isApproval = (c: RecordedCall) => c.data.startsWith(approvalSelector);
const recorded = [...vector.logs].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
const last = BigInt(recorded.at(-1)!.blockNumber);
const registrationBlocks = recorded.filter((l) => l.topics[0] === topics.registration).map((l) => BigInt(l.blockNumber));

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "crossecute-sync-")); });
afterEach(() => rm(directory, { recursive: true, force: true }));

const sync = (tamper: Tamper = {}, options: Partial<SyncOptions> = {}, finalized = 20n) => syncEvidenceArchive({
  rpc: recordedClient(tamper, finalized, true), directory, chainId, guard, fromBlock: 0n, segmentBlocks: 3n, ...options,
});
const open = (at = directory) => EvidenceArchive.open(at, { chainId, guard });
const history = async (at = directory) =>
  (await open(at)).logs(0n, 1_000n).map(({ blockNumber, logIndex, topics: t, data }) =>
    ({ blockNumber: Number(blockNumber), logIndex, topics: t, data }));
async function files(at = directory): Promise<Record<string, string>> {
  const root = (await open(at)).path;
  const names = ["manifest.json", ...(await readdir(join(root, "segments"))).map((n) => join("segments", n))];
  return Object.fromEntries(await Promise.all(names.sort().map(async (n) => [n, await readFile(join(root, n), "utf8")])));
}

describe("evidence archive sync", () => {
  it("collects every guard log up to the finalized block, in segments", async () => {
    const result = await sync();
    expect(result).toMatchObject({ cursor: 20n, finalized: 20n, segments: 7, logs: recorded.length });
    expect(await history()).toEqual(recorded);
    expect((await open()).segments.map(({ fromBlock, toBlock }) => [fromBlock, toBlock]))
      .toEqual([[0n, 2n], [3n, 5n], [6n, 8n], [9n, 11n], [12n, 14n], [15n, 17n], [18n, 20n]]);
  });

  it("stops at the finalized block and continues from the cursor", async () => {
    expect(await sync({}, {}, 4n)).toMatchObject({ cursor: 4n });
    expect((await history()).every((l) => l.blockNumber <= 4)).toBe(true);
    expect(await sync({}, {}, last)).toMatchObject({ cursor: last });
    expect(await history()).toEqual(recorded);
    expect(await sync({}, { fromBlock: 0n }, 3n)).toMatchObject({ cursor: last, segments: 0 });
  });

  it("writes nothing new when repeated", async () => {
    await sync();
    const before = await files();
    expect(await sync()).toMatchObject({ segments: 0, logs: 0, approvals: 0 });
    expect(await files()).toEqual(before);
  });

  it("captures each cached approval as the guard held it at the registration's block", async () => {
    const reads: bigint[] = [];
    const result = await sync({ call: (c, block) => { if (isApproval(c)) reads.push(block); return c; } });
    expect(result.approvals).toBeGreaterThan(0);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((block) => registrationBlocks.includes(block))).toBe(true);
    const archive = await open();
    const approvals = archive.segments.flatMap((s) => s.approvals);
    expect(approvals).toHaveLength(result.approvals);
    for (const approval of approvals) {
      expect(approval.childSafe).toBe(child);
      expect(registrationBlocks).toContain(approval.blockNumber);
      const decoded = decodeFunctionResult({ abi: crossecuteGuardAbi, functionName: "getApproval", data: approval.result });
      expect(decoded.signatures).not.toBe("0x");
    }
  });

  it("records no approval the guard denies, and stops when the read itself fails", async () => {
    const reverted = vector.calls.find((c) => !c.ok)!.result;
    const denied = await sync({ call: (c) => isApproval(c) ? { ...c, ok: false, result: reverted } : c });
    expect(denied).toMatchObject({ cursor: 20n, approvals: 0 });

    const other = join(directory, "failing");
    const failing = sync(
      { call: (c) => { if (isApproval(c)) throw new Error("socket closed"); return c; } }, { directory: other });
    await expect(failing).rejects.toThrow("socket closed");
    const cursor = (await open(other)).cursor ?? -1n;
    expect(cursor).toBeLessThan(registrationBlocks[0]);
  });

  it("resumes after an interruption with the same files as an uninterrupted run", async () => {
    await sync();
    const clean = await files();
    for (const method of ["eth_getLogs", "eth_getBlockByNumber", "eth_call"]) {
      for (let failAt = 1; ; failAt++) {
        const at = join(directory, `${method}-${failAt}`);
        let seen = 0;
        const failed = await sync(
          { request: (m) => { if (m === method && ++seen === failAt) throw new Error("interrupted"); } },
          { directory: at },
        ).then(() => false, () => true);
        if (!failed) break;
        await sync({}, { directory: at });
        expect(await files(at)).toEqual(clean);
      }
    }
  });

  it("shrinks log requests the RPC refuses", async () => {
    const widths: bigint[] = [];
    await sync({
      request(method, params) {
        if (method !== "eth_getLogs") return;
        const [filter] = params;
        const width = BigInt(filter.toBlock) - BigInt(filter.fromBlock) + 1n;
        if (width > 2n) throw new Error("block range too wide");
        widths.push(width);
      },
    }, { segmentBlocks: 100n, logRange: 100n }, 40n);
    expect(await history()).toEqual(recorded);
    expect(widths.every((w) => w <= 2n)).toBe(true);
    expect(widths.reduce((a, b) => a + b, 0n)).toBe(41n);
  });

  it("fails when a single block's logs are refused, keeping earlier segments", async () => {
    const refuse = (method: string, params: any[]) => {
      if (method === "eth_getLogs" && BigInt(params[0].toBlock) >= 4n) throw new Error("unavailable");
    };
    await expect(sync({ request: refuse })).rejects.toThrow("unavailable");
    expect((await open()).cursor).toBe(2n);
  });

  it("rejects another chain, a missing guard, a replaced block and a changed first block", async () => {
    await expect(sync({ chainId: 1n })).rejects.toThrow("serves chain 1, not 10");
    await expect(sync({ code: "0x" })).rejects.toThrow("no contract at guard");
    await expect(readdir(directory)).resolves.toEqual([]);
    await sync({}, {}, 4n);
    await expect(sync({ blockHash: (n) => toHex(n + 1n, { size: 32 }) })).rejects.toThrow("in the archive");
    await expect(sync({}, { fromBlock: 1n })).rejects.toThrow("conflicting archive file");
    expect((await open()).cursor).toBe(4n);
  });

  it("refuses logs the RPC returns for another address", async () => {
    const client = recordedClient({}, 20n, true);
    const getLogs = async (args: never) =>
      (await client.getLogs(args)).map((l: any) => ({ ...l, address: lone }));
    await expect(syncEvidenceArchive({
      rpc: { ...client, getLogs: getLogs as never }, directory, chainId, guard, fromBlock: 0n,
    })).rejects.toThrow("not the guard's");
  });

  it("continues a restored copy", async () => {
    await sync({}, {}, 4n);
    const copy = join(directory, "restored");
    await cp(join(directory, chainId.toString()), join(copy, chainId.toString()), { recursive: true });
    await sync({}, { directory: copy });
    expect(await history(copy)).toEqual(recorded);
  });

  it("keeps going past a registration record it cannot read", async () => {
    const log = vector.logs.find((l) => l.topics[0] === topics.registration)!;
    // `operation` 2 is no Safe transaction: the fourth word of the SafeTx tuple.
    const word = (data: Hex, i: number) => BigInt(sliceHex(data, 32 * i, 32 * (i + 1)));
    const outer = Number(word(log.data, 0)) / 32;
    const safeTx = outer + Number(word(log.data, outer)) / 32;
    const at = 2 + 64 * (safeTx + 3);
    const data = `${log.data.slice(0, at)}${toHex(2, { size: 32 }).slice(2)}${log.data.slice(at + 64)}` as Hex;
    expect(data).not.toBe(log.data);
    await expect(sync({ logs: replace(log, { data }) })).resolves.toMatchObject({ cursor: 20n });
  });
});
