import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, readdir, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { type Address, type Hex, getAddress, keccak256, stringToHex } from "viem";
import { address, array, bytesHex, object, uint, word } from "./json.js";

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

/** The one accepted text of a file holding `body`. */
function render(body: object): string {
  const text = JSON.stringify(body);
  return `{"keccak256":"${keccak256(stringToHex(text))}","body":${text}}\n`;
}

const isCode = (error: unknown, code: string) => (error as NodeJS.ErrnoException).code === code;

async function readBody(path: string): Promise<unknown> {
  const text = await readFile(path, "utf8");
  try {
    const { body } = JSON.parse(text) as { body: object };
    if (render(body) === text) return body;
  } catch {
    // Unparseable text is corrupt too.
  }
  throw new Error(`corrupt archive file: ${path}`);
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function makeDirectory(path: string): Promise<void> {
  const created = await mkdir(path, { recursive: true });
  if (!created) return;
  for (let at = path; at !== dirname(created); at = dirname(at)) await syncDirectory(dirname(at));
}

/**
 * Installs a complete, flushed file at once and never replaces one. Writing the same body again succeeds;
 * another body rejects.
 */
async function writeOnce(path: string, body: object): Promise<void> {
  const text = render(body);
  const temporary = join(dirname(path), `.tmp-${randomUUID()}`);
  const handle = await open(temporary, "wx");
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    try {
      await link(temporary, path);
    } catch (error) {
      if (!isCode(error, "EEXIST")) throw error;
      if (await readFile(path, "utf8") !== text) throw new Error(`conflicting archive file: ${path}`);
    }
    await syncDirectory(dirname(path));
  } finally {
    await unlink(temporary);
  }
}

const manifestBody = ({ chainId, guard, fromBlock }: ArchiveScope) =>
  ({ version: "1", chainId: chainId.toString(), guard: getAddress(guard), fromBlock: fromBlock.toString() });

function segmentBody({ chainId, guard }: ArchiveScope, segment: ArchiveSegment) {
  return {
    chainId: chainId.toString(),
    guard: getAddress(guard),
    fromBlock: segment.fromBlock.toString(),
    toBlock: segment.toBlock.toString(),
    toBlockHash: segment.toBlockHash,
    logs: segment.logs.map((l) => ({
      blockNumber: l.blockNumber.toString(), blockHash: l.blockHash, transactionHash: l.transactionHash,
      logIndex: l.logIndex.toString(), topics: l.topics, data: l.data,
    })),
    approvals: segment.approvals.map((a) => ({
      childSafe: getAddress(a.childSafe), messageHash: a.messageHash, blockNumber: a.blockNumber.toString(), result: a.result,
    })),
  };
}

function parseSegment(value: unknown, scope: ArchiveScope, at: string): ArchiveSegment {
  const o = object(value, ["chainId", "guard", "fromBlock", "toBlock", "toBlockHash", "logs", "approvals"], at);
  if (uint(o.chainId, `${at}.chainId`) !== scope.chainId || address(o.guard, `${at}.guard`) !== getAddress(scope.guard)) {
    throw new Error(`${at}: belongs to another chain or guard`);
  }
  return {
    fromBlock: uint(o.fromBlock, `${at}.fromBlock`),
    toBlock: uint(o.toBlock, `${at}.toBlock`),
    toBlockHash: word(o.toBlockHash, `${at}.toBlockHash`),
    logs: array(o.logs, `${at}.logs`).map((entry, i) => {
      const where = `${at}.logs[${i}]`;
      const l = object(entry, ["blockNumber", "blockHash", "transactionHash", "logIndex", "topics", "data"], where);
      return {
        blockNumber: uint(l.blockNumber, `${where}.blockNumber`), blockHash: word(l.blockHash, `${where}.blockHash`),
        transactionHash: word(l.transactionHash, `${where}.transactionHash`),
        logIndex: Number(uint(l.logIndex, `${where}.logIndex`)),
        topics: array(l.topics, `${where}.topics`).map((t, j) => word(t, `${where}.topics[${j}]`)),
        data: bytesHex(l.data, `${where}.data`),
      };
    }),
    approvals: array(o.approvals, `${at}.approvals`).map((entry, i) => {
      const where = `${at}.approvals[${i}]`;
      const a = object(entry, ["childSafe", "messageHash", "blockNumber", "result"], where);
      return {
        childSafe: address(a.childSafe, `${where}.childSafe`), messageHash: word(a.messageHash, `${where}.messageHash`),
        blockNumber: uint(a.blockNumber, `${where}.blockNumber`), result: bytesHex(a.result, `${where}.result`),
      };
    }),
  };
}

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
    await writeOnce(join(path, manifestName), manifestBody(scope));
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
    const m = object(manifest, ["version", "chainId", "guard", "fromBlock"], manifestPath);
    if (m.version !== "1") throw new Error(`${manifestPath}: unsupported archive version`);
    if (uint(m.chainId, `${manifestPath}.chainId`) !== chainId ||
        address(m.guard, `${manifestPath}.guard`) !== getAddress(guard)) {
      throw new Error(`${manifestPath}: belongs to another chain or guard`);
    }
    const fromBlock = uint(m.fromBlock, `${manifestPath}.fromBlock`);
    const archive = new EvidenceArchive(path, { chainId, guard: getAddress(guard), fromBlock });
    // Interrupted writes leave only `.tmp-` files, which no read uses.
    const starts = (await readdir(join(path, segmentDirectory)))
      .flatMap((name) => /^(0|[1-9][0-9]*)\.json$/.exec(name)?.slice(1, 2) ?? [])
      .map(BigInt)
      .sort((a, b) => (a < b ? -1 : 1));
    for (const start of starts) {
      const file = archive.segmentPath(start);
      archive.add(parseSegment(await readBody(file), archive.scope, file), start, file);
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
    const body = segmentBody(this.scope, segment);
    const parsed = parseSegment(body, this.scope, file);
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
