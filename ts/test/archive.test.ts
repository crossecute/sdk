import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Hex, keccak256, stringToHex, toHex } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ArchiveScope, type ArchiveSegment, EvidenceArchive } from "../src/index.js";
import { chainId, child, guard, lone } from "./evidenceVector.js";

const scope: ArchiveScope = { chainId, guard, fromBlock: 5n };
const hash = (n: bigint) => toHex(n, { size: 32 });
const log = (blockNumber: bigint, logIndex: number, data: Hex = "0x01") =>
  ({ blockNumber, blockHash: hash(blockNumber), transactionHash: hash(blockNumber), logIndex, topics: [hash(7n)], data });
const segment = (fromBlock: bigint, toBlock: bigint, rest: Partial<ArchiveSegment> = {}): ArchiveSegment =>
  ({ fromBlock, toBlock, toBlockHash: hash(toBlock), logs: [], approvals: [], ...rest });

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "crossecute-archive-")); });
afterEach(() => rm(directory, { recursive: true, force: true }));

const segments = (archive: EvidenceArchive) => join(archive.path, "segments");

async function twoSegments(): Promise<EvidenceArchive> {
  const archive = await EvidenceArchive.create(directory, scope);
  await archive.append(segment(5n, 9n, {
    logs: [log(6n, 0), log(6n, 3)],
    approvals: [{ childSafe: child, messageHash: hash(1n), blockNumber: 6n, result: "0xaa" }],
  }));
  await archive.append(segment(10n, 20n, {
    logs: [log(12n, 1)],
    approvals: [{ childSafe: child, messageHash: hash(1n), blockNumber: 12n, result: "0xbb" }],
  }));
  return archive;
}

describe("evidence archive files", () => {
  it("reopens with its logs, approvals and cursor", async () => {
    await twoSegments();
    const archive = await EvidenceArchive.open(directory, scope);
    expect(archive.scope).toEqual(scope);
    expect(archive.cursor).toBe(20n);
    expect(archive.logs(6n, 11n)).toEqual([log(6n, 0), log(6n, 3)]);
    expect(archive.logs(7n, 12n)).toEqual([log(12n, 1)]);
    expect(archive.logs(13n, 100n)).toEqual([]);
    expect(archive.approval(child, hash(1n), 11n)?.result).toBe("0xaa");
    expect(archive.approval(child, hash(1n), 20n)?.result).toBe("0xbb");
    expect(archive.approval(child, hash(1n), 5n)).toBeUndefined();
    expect(archive.approval(lone, hash(1n), 20n)).toBeUndefined();
  });

  it("accepts the same write twice and refuses a conflicting one", async () => {
    const first = await EvidenceArchive.create(directory, scope);
    const stale = await EvidenceArchive.open(directory, scope);
    const other = await EvidenceArchive.open(directory, scope);
    await first.append(segment(5n, 9n, { logs: [log(6n, 0)] }));
    const file = join(segments(first), "5.json");
    const written = await readFile(file, "utf8");
    await stale.append(segment(5n, 9n, { logs: [log(6n, 0)] }));
    await expect(other.append(segment(5n, 9n, { logs: [log(6n, 0, "0x02")] }))).rejects.toThrow("conflicting archive file");
    expect(other.cursor).toBeUndefined();
    expect(await readFile(file, "utf8")).toBe(written);
    expect(await readdir(segments(first))).toEqual(["5.json"]);
    await expect(EvidenceArchive.create(directory, { ...scope, fromBlock: 6n })).rejects.toThrow("conflicting archive file");
  });

  it("refuses segments that leave a gap or disorder the history", async () => {
    const archive = await EvidenceArchive.create(directory, scope);
    await expect(archive.append(segment(6n, 9n))).rejects.toThrow("starts at block 5");
    await expect(archive.append(segment(5n, 4n))).rejects.toThrow("empty block range");
    await expect(archive.append(segment(5n, 9n, { logs: [log(10n, 0)] }))).rejects.toThrow("outside blocks");
    await expect(archive.append(segment(5n, 9n, { logs: [log(6n, 1), log(6n, 1)] }))).rejects.toThrow("out of order");
    expect(await readdir(segments(archive))).toEqual([]);
  });

  it("refuses a log index a number cannot hold exactly", async () => {
    const archive = await EvidenceArchive.create(directory, scope);
    await archive.append(segment(5n, 9n, { logs: [log(6n, Number.MAX_SAFE_INTEGER)] }));
    const path = join(segments(archive), "5.json");
    expect(await readFile(path, "utf8")).toContain(`"logIndex":"${Number.MAX_SAFE_INTEGER}"`);
    await expect(archive.append(segment(10n, 11n, { logs: [log(10n, 2 ** 53)] })))
      .rejects.toThrow("10.json.logs[0].logIndex: exceeds Number.MAX_SAFE_INTEGER");
    expect(await readdir(segments(archive))).toEqual(["5.json"]);
    // A well-formed file, digest included, holding an index past 2^53 that `Number` would round.
    const { body } = JSON.parse(await readFile(path, "utf8"));
    const text = JSON.stringify({ ...body, logs: [{ ...body.logs[0], logIndex: "9007199254740993" }] });
    await writeFile(path, `{"keccak256":"${keccak256(stringToHex(text))}","body":${text}}\n`);
    await expect(EvidenceArchive.open(directory, scope)).rejects.toThrow("5.json.logs[0].logIndex: exceeds Number.MAX_SAFE_INTEGER");
  });

  it("reports a missing segment and recovers once it is restored", async () => {
    const archive = await twoSegments();
    const file = join(segments(archive), "5.json");
    const saved = await readFile(file);
    await rm(file);
    await expect(EvidenceArchive.open(directory, scope)).rejects.toThrow("missing archive segment starting at block 5");
    await writeFile(file, saved);
    expect((await EvidenceArchive.open(directory, scope)).cursor).toBe(20n);
  });

  it("detects altered, truncated and unparseable files", async () => {
    const archive = await twoSegments();
    for (const path of [join(segments(archive), "10.json"), join(archive.path, "manifest.json")]) {
      const saved = await readFile(path, "utf8");
      for (const damaged of [saved.replace(/"chainId":"10"/, '"chainId":"11"'), saved.slice(0, -3), "", "{}", saved + " "]) {
        await writeFile(path, damaged);
        await expect(EvidenceArchive.open(directory, scope)).rejects.toThrow("corrupt archive file");
      }
      await writeFile(path, saved);
    }
    expect((await EvidenceArchive.open(directory, scope)).cursor).toBe(20n);
  });

  it("refuses another chain or guard, including files copied from one", async () => {
    const archive = await twoSegments();
    await expect(EvidenceArchive.open(directory, { chainId: 1n, guard })).rejects.toThrow("no archive of guard");
    await expect(EvidenceArchive.open(directory, { chainId, guard: lone })).rejects.toThrow("no archive of guard");
    for (const other of [{ ...scope, chainId: 1n }, { ...scope, guard: lone }]) {
      const foreign = await EvidenceArchive.create(directory, other);
      await cp(join(segments(archive), "5.json"), join(segments(foreign), "5.json"));
      await expect(EvidenceArchive.open(directory, other)).rejects.toThrow("belongs to another chain or guard");
      await cp(join(archive.path, "manifest.json"), join(foreign.path, "manifest.json"));
      await expect(EvidenceArchive.open(directory, other)).rejects.toThrow("belongs to another chain or guard");
    }
  });

  it("names the manifest field it cannot read", async () => {
    const path = join((await twoSegments()).path, "manifest.json");
    const { body } = JSON.parse(await readFile(path, "utf8"));
    for (const field of ["chainId", "guard", "fromBlock"]) {
      // A well-formed file, digest included, holding one unreadable field.
      const text = JSON.stringify({ ...body, [field]: "x" });
      await writeFile(path, `{"keccak256":"${keccak256(stringToHex(text))}","body":${text}}\n`);
      await expect(EvidenceArchive.open(directory, scope)).rejects.toThrow(`manifest.json.${field}: not`);
    }
  });

  it("opens a copy, ignoring files an interrupted write left", async () => {
    const archive = await twoSegments();
    await writeFile(join(segments(archive), ".tmp-interrupted"), "{");
    const copy = join(directory, "restored");
    await cp(join(directory, chainId.toString()), join(copy, chainId.toString()), { recursive: true });
    const restored = await EvidenceArchive.open(copy, scope);
    expect(restored.segments).toEqual(archive.segments);
    await restored.append(segment(21n, 22n));
    expect(restored.cursor).toBe(22n);
    expect((await EvidenceArchive.open(directory, scope)).cursor).toBe(20n);
  });
});
