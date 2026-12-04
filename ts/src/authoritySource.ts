import { type Address, type Hex, type PublicClient, getAbiItem, isAddressEqual, keccak256, zeroHash } from "viem";
import {
  type AuthorityProposal, type AuthoritySelection, type AuthoritySubmission, type AuthoritySubmissionRecord, type ChildUpdate,
  buildAuthorityProposal, checkedAuthoritySubmission,
} from "./authorityProposal.js";
import { safeSignatureEntries } from "./quorum.js";
import { type SafeTx } from "./safeTx.js";
import {
  type AuthorityGraph, type NestedSafeApproval, authorityGraphHash, authorityRecordHash, decodeAuthorityGraph,
  requireAuthorityGraph, safeMessageHash, signedSafeTxHash,
} from "./signed.js";
import { sourceAuthorityGuardAbi } from "./signedAbi.js";

const authorityActivated = getAbiItem({ abi: sourceAuthorityGuardAbi, name: "AuthorityActivated" });
const authorityPublished = getAbiItem({ abi: sourceAuthorityGuardAbi, name: "AuthorityPublished" });
const authorityExecuted = getAbiItem({ abi: sourceAuthorityGuardAbi, name: "AuthorityUpdateExecuted" });

type AuthorityRpc = Pick<PublicClient, "readContract" | "getLogs">;

export type PublishedActivation = {
  graph: AuthorityGraph;
  updateHead: Hex;
  authorityHash: Hex;
  blockNumber: bigint;
  logIndex: number;
};

export type PublishedAuthority = AuthoritySubmission & {
  bytes: Hex;
  updateHead: Hex;
  previousUpdateHash: Hex;
  blockNumber: bigint;
  logIndex: number;
};

/** Binds RPC reads to one source block. `fromBlock` is the earliest block with a log from the guard. */
export class AuthoritySource {
  constructor(
    protected readonly rpc: AuthorityRpc,
    readonly chainId: bigint,
    readonly guard: Address,
    readonly blockNumber: bigint,
    readonly fromBlock: bigint,
    readonly logRange = 10_000n,
  ) {
    if (fromBlock < 0n || blockNumber < fromBlock || logRange <= 0n) throw new Error("invalid authority RPC history bounds");
  }

  selection(sourceSafe: Address): Promise<AuthoritySelection> {
    return this.rpc.readContract({
      address: this.guard, abi: sourceAuthorityGuardAbi, functionName: "selection",
      args: [sourceSafe], blockNumber: this.blockNumber,
    });
  }

  /** The nonempty log search results of each block window from `atOrBefore` back to `fromBlock`, newest first. */
  protected async *logWindows<Log>(
    atOrBefore: bigint, search: (fromBlock: bigint, toBlock: bigint) => Promise<readonly Log[]>,
  ): AsyncGenerator<readonly Log[]> {
    for (let end = atOrBefore < this.blockNumber ? atOrBefore : this.blockNumber; end >= this.fromBlock;) {
      const start = end - this.fromBlock >= this.logRange ? end - this.logRange + 1n : this.fromBlock;
      const hits = await search(start, end);
      if (hits.length) yield hits;
      end = start - 1n;
    }
  }

  private async findLog<Log>(
    name: string, sourceSafe: Address, updateHead: Hex, atOrBefore: bigint,
    search: (fromBlock: bigint, toBlock: bigint) => Promise<readonly Log[]>,
  ): Promise<Log> {
    for await (const hits of this.logWindows(atOrBefore, search)) {
      if (hits.length > 1) throw new Error(`multiple ${name} logs for ${updateHead}`);
      return hits[0];
    }
    throw new Error(`RPC history is missing ${name} for ${sourceSafe} at ${updateHead}`);
  }

  private publishedHash(sourceSafe: Address, updateHead: Hex): Promise<Hex> {
    return this.rpc.readContract({
      address: this.guard, abi: sourceAuthorityGuardAbi, functionName: "publishedAuthority",
      args: [sourceSafe, updateHead], blockNumber: this.blockNumber,
    });
  }

  /** `atOrBefore` bounds the log search: an update executes no later than a head built on it. */
  async submission(sourceSafe: Address, updateHead: Hex, atOrBefore = this.blockNumber): Promise<PublishedAuthority> {
    const hash = await this.publishedHash(sourceSafe, updateHead);
    if (hash === zeroHash) throw new Error(`no source publication for ${sourceSafe} at ${updateHead}`);
    return this.loadSubmission(sourceSafe, updateHead, hash, atOrBefore);
  }

  private async loadSubmission(sourceSafe: Address, updateHead: Hex, hash: Hex, atOrBefore: bigint): Promise<PublishedAuthority> {
    const log = await this.findLog(authorityPublished.name, sourceSafe, updateHead, atOrBefore, (fromBlock, toBlock) => this.rpc.getLogs({
      address: this.guard, event: authorityPublished, args: { sourceSafe, updateHead }, fromBlock, toBlock, strict: true,
    }));
    const { submission: bytes } = log.args;
    if (keccak256(bytes) !== hash) throw new Error(`authority publication hash mismatch for ${updateHead}`);
    const { previousUpdateHash, ...submission } = checkedAuthoritySubmission({ chainId: this.chainId, guard: this.guard, safe: sourceSafe, updateHead, bytes });
    return {
      ...submission, bytes, updateHead, previousUpdateHash,
      blockNumber: log.blockNumber, logIndex: log.logIndex,
    };
  }

  /**
   * The graph a Safe activated with at `updateHead`. It must hash to `authorityHash`, which defaults to the
   * hash `AuthorityUpdateExecuted` records for that head.
   */
  async activation(sourceSafe: Address, updateHead: Hex, authorityHash?: Hex): Promise<PublishedActivation> {
    const args = { sourceSafe, updateHead };
    const log = await this.findLog(authorityActivated.name, sourceSafe, updateHead, this.blockNumber, (fromBlock, toBlock) => this.rpc.getLogs({
      address: this.guard, event: authorityActivated, args, fromBlock, toBlock, strict: true,
    }));
    const expected = authorityHash ?? (await this.findLog(authorityExecuted.name, sourceSafe, updateHead, log.blockNumber, (fromBlock, toBlock) => this.rpc.getLogs({
      address: this.guard, event: authorityExecuted, args, fromBlock, toBlock, strict: true,
    }))).args.authorityHash;
    const graph = decodeAuthorityGraph(log.args.graph);
    this.requireWitness(sourceSafe, updateHead, graph, expected);
    return { graph, updateHead, authorityHash: expected, blockNumber: log.blockNumber, logIndex: log.logIndex };
  }

  private requireWitness(sourceSafe: Address, updateHead: Hex, graph: AuthorityGraph, authorityHash: Hex): void {
    requireAuthorityGraph(graph, sourceSafe);
    if (authorityGraphHash(this.chainId, graph) !== authorityHash) {
      throw new Error(`authority witness hash mismatch for ${sourceSafe} at ${updateHead}`);
    }
  }

  /** The selected graph, from the head's publication or, for an activation, from `AuthorityActivated`. */
  async witness(sourceSafe: Address, selected: AuthoritySelection): Promise<AuthorityGraph> {
    if (selected.authorityHash === zeroHash && selected.updateHead === zeroHash) return { nodes: [] };
    const published = await this.publishedHash(sourceSafe, selected.updateHead);
    if (published === zeroHash) {
      return (await this.activation(sourceSafe, selected.updateHead, selected.authorityHash)).graph;
    }
    const { newGraph } = await this.loadSubmission(sourceSafe, selected.updateHead, published, this.blockNumber);
    this.requireWitness(sourceSafe, selected.updateHead, newGraph, selected.authorityHash);
    return newGraph;
  }

  /** Walks the published source history from the requested target back to the receiver's head. */
  async successors(sourceSafe: Address, fromHead: Hex, toHead: Hex): Promise<PublishedAuthority[]> {
    if (fromHead === zeroHash || toHead === zeroHash) throw new Error("catch-up requires initialized authority heads");
    const updates: PublishedAuthority[] = [];
    const seen = new Set<Hex>();
    let atOrBefore = this.blockNumber;
    for (let head = toHead; head !== fromHead;) {
      if (seen.has(head)) throw new Error("cycle in published authority history");
      seen.add(head);
      const hash = await this.publishedHash(sourceSafe, head);
      if (hash === zeroHash) {
        throw new Error(`receiver head ${fromHead} is not an ancestor of ${toHead}: the receiver is ahead of source block ${this.blockNumber} or on another branch`);
      }
      const update = await this.loadSubmission(sourceSafe, head, hash, atOrBefore);
      updates.push(update);
      atOrBefore = update.blockNumber;
      head = update.previousUpdateHash;
    }
    return updates.reverse();
  }
}

export async function planAuthorityProposal(
  source: AuthoritySource,
  input: Pick<Parameters<typeof buildAuthorityProposal>[0], "safe" | "nonce" | "newGraph" | "action" | "childUpdates">,
): Promise<AuthorityProposal> {
  const selection = await source.selection(input.safe);
  const currentGraph = await source.witness(input.safe, selection);
  const childUpdates = input.childUpdates ?? await planChildUpdates(source, currentGraph, input.newGraph);
  return buildAuthorityProposal({ ...input, selection, currentGraph, childUpdates, chainId: source.chainId, guard: source.guard });
}

/**
 * What a saved submission needs to prepare its execution again: the proposal it came from, with the current
 * graph read from `source`, and the signatures and nested approvals to pass to `prepareAuthorityExecution`.
 * The Safe's selected head must still be the submission's predecessor.
 */
export async function rebuildAuthorityProposal(
  source: Pick<AuthoritySource, "chainId" | "guard" | "selection" | "witness">, record: AuthoritySubmissionRecord,
) {
  if (source.chainId !== record.chainId || !isAddressEqual(source.guard, record.guard)) {
    throw new Error("the saved submission belongs to another chain or guard");
  }
  const { evidence, newGraph, childUpdates, previousUpdateHash } = checkedAuthoritySubmission(record);
  const selection = await source.selection(record.safe);
  if (selection.updateHead !== previousUpdateHash) {
    throw new Error(`${record.safe} now selects ${selection.updateHead}, not ${previousUpdateHash}: the saved submission is no longer its next update`);
  }
  const proposal: AuthorityProposal = {
    envelope: { chainId: record.chainId, safe: record.safe, tx: narrowedSafeTx(evidence.signedSafeTx.safeTx) },
    guard: record.guard, currentGraph: await source.witness(record.safe, selection), newGraph, childUpdates,
  };
  const nestedApprovals: NestedSafeApproval[] = evidence.nestedApprovals.map((entry) => ({
    ...entry, approval: { ...entry.approval, safeTx: narrowedSafeTx(entry.approval.safeTx) },
  }));
  return { proposal, portableSignatures: evidence.signedSafeTx.signatures, nestedApprovals };
}

/** An ABI-decoded Safe transaction with its `operation` narrowed to CALL or DELEGATECALL. */
function narrowedSafeTx(tx: Omit<SafeTx, "operation"> & { operation: number }): SafeTx {
  const { operation } = tx;
  if (operation !== 0 && operation !== 1) throw new Error("invalid operation in signed Safe transaction");
  return { ...tx, operation };
}

/** Proves retained positions and the nested positions used by each published child vote. */
export async function planChildUpdates(
  source: AuthoritySource, currentGraph: AuthorityGraph, newGraph: AuthorityGraph,
): Promise<ChildUpdate[]> {
  const selected = new Map(currentGraph.nodes.slice(1).map((node) => [node.record.safe.toLowerCase(), node]));
  const proven = new Map<string, AuthorityGraph["nodes"][number]["record"]>();
  const open = new Set<string>();
  const result: ChildUpdate[] = [];
  const key = (safe: Address, position: Hex) => `${safe.toLowerCase()}:${position}`;
  for (const [safe, node] of selected) proven.set(`${safe}:${node.position}`, node.record);

  async function prove(safe: Address, position: Hex, atOrBefore = source.blockNumber): Promise<AuthorityGraph["nodes"][number]["record"]> {
    const id = key(safe, position);
    const existing = proven.get(id);
    if (existing) return existing;
    if (!selected.has(safe.toLowerCase())) throw new Error(`no selected predecessor for nested voter ${safe}`);
    if (open.has(id)) throw new Error(`circular child update proof at ${id}`);
    open.add(id);

    const update = await source.submission(safe, position, atOrBefore);
    const prior = await prove(safe, update.previousUpdateHash, update.blockNumber);
    // The receiver counts a nested voter at the position the voting update's new graph names for it.
    const positions = new Map(update.newGraph.nodes.slice(1).map((node) => [node.record.safe.toLowerCase(), node]));
    const { evidence } = update;

    async function proveVoters(signatures: Hex, digest: Hex, threshold: bigint) {
      for (const { contract } of safeSignatureEntries(signatures, threshold)) {
        if (!contract) continue;
        const { owner: child, payload } = contract;
        const named = positions.get(child.toLowerCase());
        if (!named) throw new Error(`published vote does not name nested voter ${child}`);
        const record = await prove(child, named.position, update.blockNumber);
        if (authorityRecordHash(record) !== authorityRecordHash(named.record)) throw new Error("nested voter record mismatch");
        const messageHash = safeMessageHash(source.chainId, child, digest);
        if (payload !== "0x") {
          await proveVoters(payload, messageHash, record.threshold);
        } else {
          const cached = evidence.nestedApprovals.find((approval) =>
            isAddressEqual(approval.childSafe, child) && approval.messageHash === messageHash);
          if (!cached) throw new Error(`published vote is missing approval for ${child}`);
          const approvalHash = signedSafeTxHash(source.chainId, child, cached.approval.safeTx);
          await proveVoters(cached.approval.signatures, approvalHash, record.threshold);
        }
      }
    }

    await proveVoters(evidence.signedSafeTx.signatures, position, prior.threshold);
    const newRecord = update.newGraph.nodes[0].record;
    result.push({
      sourceSafe: safe, evidence, newRecord,
      newGraphEntries: update.newGraph.nodes.map((node) => ({
        position: node.position, recordHash: authorityRecordHash(node.record),
      })),
    });
    open.delete(id);
    proven.set(id, newRecord);
    return newRecord;
  }

  for (const { record, position } of newGraph.nodes.slice(1)) {
    if (!selected.has(record.safe.toLowerCase())) continue;
    const provenRecord = await prove(record.safe, position);
    if (authorityRecordHash(provenRecord) !== authorityRecordHash(record)) throw new Error("retained child record mismatch");
  }
  return result;
}

/** Warn when a child has advanced independently of its parent's selected graph. */
export async function staleAuthorityChildren(source: AuthoritySource, graph: AuthorityGraph) {
  const latest = await Promise.all(graph.nodes.slice(1).map((node) => source.selection(node.record.safe)));
  return graph.nodes.slice(1).flatMap((node, i) => latest[i].updateHead === node.position ? []
    : [{ safe: node.record.safe, selectedHead: node.position, latest: latest[i] }]);
}
