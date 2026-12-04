import {
  type Address, type Hex, type PublicClient, encodeFunctionResult, getAbiItem, isAddressEqual, parseEventLogs,
} from "viem";
import { type ArchivedApproval, type ArchivedLog, EvidenceArchive } from "./archive.js";
import { visitNestedApprovals } from "./quorum.js";
import { isContractRevert } from "./rpc.js";
import { type SignedSafeTx, signedSafeTxHash } from "./signed.js";
import { crossecuteGuardAbi } from "./signedAbi.js";

export type SyncClient = Pick<PublicClient, "getChainId" | "getBlock" | "getCode" | "getLogs" | "readContract">;

/** Contract signature entries followed per registration record; a graph that can be delivered uses far fewer. */
const APPROVAL_LIMIT = 1024;
/** Successful requests before a reduced log range doubles again. */
const GROW_AFTER = 8;

const registrationPublished = getAbiItem({ abi: crossecuteGuardAbi, name: "RootRegistrationPublished" });

export type SyncResult = {
  /** Undefined while no block at or after the guard's first has been finalized. */
  cursor: bigint | undefined;
  finalized: bigint;
  segments: number;
  logs: number;
  approvals: number;
};

export type SyncOptions = {
  /** Needs contract state at each registration's block, not only at the finalized one. */
  rpc: SyncClient;
  directory: string;
  chainId: bigint;
  guard: Address;
  /** The earliest block with a log from the guard. Fixed by the first run. */
  fromBlock: bigint;
  segmentBlocks?: bigint;
  /** The most blocks per log request. A refused request is retried over half as many. */
  logRange?: bigint;
  log?: (line: string) => void;
};

/** The chain's finalized block, after checking that the RPC serves `chainId`. */
export async function finalizedBlock(rpc: Pick<SyncClient, "getChainId" | "getBlock">, chainId: bigint): Promise<bigint> {
  const served = BigInt(await rpc.getChainId());
  if (served !== chainId) throw new Error(`the RPC serves chain ${served}, not ${chainId}`);
  return (await rpc.getBlock({ blockTag: "finalized" })).number;
}

/** Fetches ranges of any size, shrinking requests the RPC refuses. */
function guardLogs(rpc: SyncClient, guard: Address, logRange: bigint) {
  let range = logRange, successes = 0;
  return async (fromBlock: bigint, toBlock: bigint): Promise<ArchivedLog[]> => {
    const logs: ArchivedLog[] = [];
    for (let start = fromBlock; start <= toBlock;) {
      const end = toBlock - start >= range ? start + range - 1n : toBlock;
      let hits;
      try {
        hits = await rpc.getLogs({ address: guard, fromBlock: start, toBlock: end });
      } catch (error) {
        if (end === start) throw error;
        range = (end - start + 1n) / 2n;
        successes = 0;
        continue;
      }
      for (const hit of hits) {
        const { blockNumber, blockHash, transactionHash, logIndex, topics, data } = hit;
        if (hit.removed || blockNumber === null || blockHash === null || transactionHash === null || logIndex === null ||
            blockNumber < start || blockNumber > end || !isAddressEqual(hit.address, guard)) {
          throw new Error(`RPC returned a log that is not the guard's in blocks ${start} to ${end}`);
        }
        logs.push({ blockNumber, blockHash, transactionHash, logIndex, topics: [...topics], data });
      }
      start = end + 1n;
      if (range < logRange && ++successes >= GROW_AFTER) {
        range = range * 2n < logRange ? range * 2n : logRange;
        successes = 0;
      }
    }
    return logs.sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);
  };
}

/** The cached approvals each registration record could need, as the guard held them at the record's block. */
async function registrationApprovals(
  rpc: SyncClient, chainId: bigint, guard: Address, logs: readonly ArchivedLog[], log: (line: string) => void,
): Promise<ArchivedApproval[]> {
  const captured = new Map<string, { approval: SignedSafeTx; archived: ArchivedApproval } | undefined>();
  const records = parseEventLogs({
    abi: [registrationPublished], logs: logs.map((l) => ({ ...l, topics: l.topics as [Hex, ...Hex[]] })) as never,
    strict: true,
  });
  for (const { args: { safe, signedSafeTx }, blockNumber } of records) {
    const { safeTx, signatures } = signedSafeTx as SignedSafeTx;
    // Any caller can emit a record. One that is not a Safe transaction needs nothing.
    if (safeTx.operation !== 0 && safeTx.operation !== 1) continue;
    const complete = await visitNestedApprovals({
      chainId, digest: signedSafeTxHash(chainId, safe, safeTx), signatures, limit: APPROVAL_LIMIT,
      async approvalOf(childSafe, messageHash) {
        const key = `${childSafe}:${messageHash}:${blockNumber}`.toLowerCase();
        if (!captured.has(key)) {
          const call = { abi: crossecuteGuardAbi, functionName: "getApproval" } as const;
          try {
            const approval = await rpc.readContract({ ...call, address: guard, args: [childSafe, messageHash], blockNumber });
            const result = encodeFunctionResult({ ...call, result: approval });
            captured.set(key, { approval: approval as SignedSafeTx, archived: { childSafe, messageHash, blockNumber: blockNumber!, result } });
          } catch (error) {
            // A revert is the guard's answer that it holds none. Anything else leaves the cursor where it is.
            if (!isContractRevert(error)) throw error;
            captured.set(key, undefined);
          }
        }
        return captured.get(key)?.approval;
      },
    });
    if (!complete) log(`registration by ${safe} at block ${blockNumber}: approval limit reached, record truncated`);
  }
  return [...captured.values()].flatMap((entry) => entry ? [entry.archived] : []);
}

/**
 * One pass over the guard's finalized history from the archive's cursor. Safe to repeat, and to rerun after
 * any failure: each segment is written whole, after everything it holds was read.
 */
export async function syncEvidenceArchive({
  rpc, directory, chainId, guard, fromBlock, segmentBlocks = 10_000n, logRange = 10_000n, log = () => {},
}: SyncOptions): Promise<SyncResult> {
  if (fromBlock < 0n || segmentBlocks <= 0n || logRange <= 0n) throw new Error("invalid archive block bounds");
  const finalized = await finalizedBlock(rpc, chainId);
  const code = await rpc.getCode({ address: guard, blockNumber: finalized });
  if (!code || code === "0x") throw new Error(`no contract at guard ${guard} at finalized block ${finalized}`);
  const archive = await EvidenceArchive.create(directory, { chainId, guard, fromBlock });
  const last = archive.segments.at(-1);
  if (last && last.toBlock <= finalized) {
    const { hash } = await rpc.getBlock({ blockNumber: last.toBlock });
    if (hash !== last.toBlockHash) {
      throw new Error(`block ${last.toBlock} is ${hash} on this RPC and ${last.toBlockHash} in the archive`);
    }
  }
  const fetchLogs = guardLogs(rpc, guard, logRange);
  const result = { finalized, segments: 0, logs: 0, approvals: 0 };
  for (let start = archive.nextBlock; start <= finalized; start = archive.nextBlock) {
    const toBlock = finalized - start >= segmentBlocks ? start + segmentBlocks - 1n : finalized;
    const logs = await fetchLogs(start, toBlock);
    const approvals = await registrationApprovals(rpc, chainId, guard, logs, log);
    const { hash } = await rpc.getBlock({ blockNumber: toBlock });
    await archive.append({ fromBlock: start, toBlock, toBlockHash: hash, logs, approvals });
    result.segments++;
    result.logs += logs.length;
    result.approvals += approvals.length;
    log(`blocks ${start} to ${toBlock}: ${logs.length} logs, ${approvals.length} approvals`);
  }
  return { ...result, cursor: archive.cursor };
}
