import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type Address, type Hex, getAddress } from "viem";
import { isCode, makeDirectory, readBody, writeOnce } from "./files.js";
import { type Codec, constant, field, list, mapped, table } from "./codec.js";
import { uint } from "./json.js";

/** One guard log as the source RPC returned it. */
export type ArchivedLog = { blockNumber: bigint; blockHash: Hex; transactionHash: Hex; logIndex: number; topics: Hex[]; data: Hex };
/** `result` is what `getApproval(childSafe, messageHash)` returned at `blockNumber`. */
export type ArchivedApproval = { childSafe: Address; messageHash: Hex; blockNumber: bigint; result: Hex };
/** Every guard log of an inclusive block range, with the approvals its registrations can use. */
export type ArchiveSegment = {
  fromBlock: bigint;
  toBlock: bigint;
  toBlockHash: Hex;
  logs: readonly ArchivedLog[];
  approvals: readonly ArchivedApproval[];
};
/** `fromBlock` is the earliest block with a log from the guard. */
export type ArchiveScope = { chainId: bigint; guard: Address; fromBlock: bigint };

const manifestName = "manifest.json";
const segmentDirectory = "segments";

const scopeDirectory = (directory: string, chainId: bigint, guard: Address) =>
  join(resolve(directory), chainId.toString(), guard.toLowerCase());

const manifestCodec = table({
  version: constant("1", "archive version"), chainId: field.uint, guard: field.checksummed, fromBlock: field.uint,
});

const logIndex: Codec<number> = {
  read(v, at) {
    const n = uint(v, at);
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${at}: exceeds Number.MAX_SAFE_INTEGER`);
    return Number(n);
  },
  write: (v) => v.toString(),
};

const segmentTable = table({
  chainId: field.uint,
  guard: field.checksummed,
  fromBlock: field.uint,
  toBlock: field.uint,
  toBlockHash: field.word,
  logs: list(table({
    blockNumber: field.uint, blockHash: field.word, transactionHash: field.word, logIndex, topics: list(field.word), data: field.bytes,
  })),
  approvals: list(table({ childSafe: field.checksummed, messageHash: field.word, blockNumber: field.uint, result: field.bytes })),
});

/** A segment file names the chain and guard of its scope, which must be the archive's. */
const segmentCodec = (scope: ArchiveScope): Codec<ArchiveSegment> => mapped(
  segmentTable,
  ({ chainId, guard, ...segment }, at) => {
    if (chainId !== scope.chainId || guard !== getAddress(scope.guard)) throw new Error(`${at}: belongs to another chain or guard`);
    return segment;
  },
  (segment) => ({ ...segment, chainId: scope.chainId, guard: scope.guard }),
);

/** Logs in chain order and inside the range, so every reader sees one history. */
function requireOrdered({ fromBlock, toBlock, logs }: ArchiveSegment, at: string): void {
  if (toBlock < fromBlock) throw new Error(`${at}: empty block range`);
  logs.forEach((log, i) => {
    const previous = logs[i - 1];
    if (log.blockNumber < fromBlock || log.blockNumber > toBlock || (previous &&
        (log.blockNumber < previous.blockNumber ||
         (log.blockNumber === previous.blockNumber && log.logIndex <= previous.logIndex)))) {
      throw new Error(`${at}: logs out of order or outside blocks ${fromBlock} to ${toBlock}`);
    }
  });
}

/**
 * Immutable files of one guard's history on one chain, under `<directory>/<chainId>/<guard>`. Segments are
 * contiguous from the scope's first block. The digests detect damaged files. They do not show that the
 * contents are what the chain emitted; readers check that.
 */
export class EvidenceArchive {
  private readonly stored: ArchiveSegment[] = [];
  private readonly history: ArchivedLog[] = [];
  private readonly approvals = new Map<string, ArchivedApproval[]>();

  private constructor(readonly path: string, readonly scope: ArchiveScope) {}

  /** Opens the archive of `scope`, writing its manifest first if the directory has none. */
  static async create(directory: string, scope: ArchiveScope): Promise<EvidenceArchive> {
    const path = scopeDirectory(directory, scope.chainId, scope.guard);
    await makeDirectory(join(path, segmentDirectory));
    const manifestPath = join(path, manifestName);
    await writeOnce(manifestPath, manifestCodec.write({ ...scope, version: "1" }, manifestPath) as object);
    return EvidenceArchive.open(directory, scope);
  }

  /** Reads and checks every file. */
  static async open(directory: string, { chainId, guard }: Pick<ArchiveScope, "chainId" | "guard">): Promise<EvidenceArchive> {
    const path = scopeDirectory(directory, chainId, guard);
    const manifestPath = join(path, manifestName);
    const manifest = await readBody(manifestPath).catch((error: unknown) => {
      if (!isCode(error, "ENOENT")) throw error;
      throw new Error(`no archive of guard ${guard} on chain ${chainId} under ${directory}`);
    });
    const m = manifestCodec.read(manifest, manifestPath);
    if (m.chainId !== chainId || m.guard !== getAddress(guard)) throw new Error(`${manifestPath}: belongs to another chain or guard`);
    const { fromBlock } = m;
    const archive = new EvidenceArchive(path, { chainId, guard: getAddress(guard), fromBlock });
    // Interrupted writes leave only `.tmp-` files, which no read uses.
    const starts = (await readdir(join(path, segmentDirectory)))
      .flatMap((name) => /^(0|[1-9][0-9]*)\.json$/.exec(name)?.slice(1, 2) ?? [])
      .map(BigInt)
      .sort((a, b) => (a < b ? -1 : 1));
    for (const start of starts) {
      const file = archive.segmentPath(start);
      archive.add(segmentCodec(archive.scope).read(await readBody(file), file), start, file);
    }
    return archive;
  }

  private segmentPath(fromBlock: bigint): string {
    return join(this.path, segmentDirectory, `${fromBlock}.json`);
  }

  private add(segment: ArchiveSegment, start: bigint, at: string): void {
    if (start !== this.nextBlock) throw new Error(`missing archive segment starting at block ${this.nextBlock}: found ${at}`);
    if (segment.fromBlock !== start) throw new Error(`${at}: holds blocks from ${segment.fromBlock}`);
    requireOrdered(segment, at);
    this.stored.push(segment);
    for (const log of segment.logs) this.history.push(log);
    for (const approval of segment.approvals) {
      const key = `${approval.childSafe}:${approval.messageHash}`.toLowerCase();
      this.approvals.set(key, [...(this.approvals.get(key) ?? []), approval]);
    }
  }

  get segments(): readonly ArchiveSegment[] {
    return this.stored;
  }

  /** The last archived block, or undefined while the archive holds none. */
  get cursor(): bigint | undefined {
    return this.stored.at(-1)?.toBlock;
  }

  get nextBlock(): bigint {
    const cursor = this.cursor;
    return cursor === undefined ? this.scope.fromBlock : cursor + 1n;
  }

  /** Writing the segment is what advances the cursor. */
  async append(segment: ArchiveSegment): Promise<void> {
    const file = this.segmentPath(segment.fromBlock);
    if (segment.fromBlock !== this.nextBlock) throw new Error(`the next segment starts at block ${this.nextBlock}`);
    // Parse what will be written, so nothing unreadable reaches disk.
    const codec = segmentCodec(this.scope);
    const body = codec.write(segment, file) as object;
    const parsed = codec.read(body, file);
    requireOrdered(parsed, file);
    await writeOnce(file, body);
    this.add(parsed, segment.fromBlock, file);
  }

  /** Archived logs of an inclusive block range, in chain order. */
  logs(fromBlock: bigint, toBlock: bigint): readonly ArchivedLog[] {
    const firstAt = (block: bigint) => {
      let low = 0, high = this.history.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (this.history[middle].blockNumber < block) low = middle + 1;
        else high = middle;
      }
      return low;
    };
    return this.history.slice(firstAt(fromBlock), firstAt(toBlock + 1n));
  }

  /** The newest approval of `messageHash` by `childSafe` captured at or before `atOrBefore`. */
  approval(childSafe: Address, messageHash: Hex, atOrBefore: bigint): ArchivedApproval | undefined {
    const captured = this.approvals.get(`${childSafe}:${messageHash}`.toLowerCase()) ?? [];
    return captured.filter((a) => a.blockNumber <= atOrBefore).at(-1);
  }
}
