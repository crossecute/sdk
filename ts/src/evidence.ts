import { type Address, type Hex, sliceHex, size, toFunctionSelector } from "viem";
import { AuthoritySource } from "./authority.js";
import { InvalidSignedEvidence, requireSafeQuorum } from "./quorum.js";
import { isContractRevert } from "./rpc.js";
import {
  type AuthorityGraph, type ExecutionLeaf, type SafeTxEvidence, type SignedSafeTx, decodeExecutionLeaf,
  dispatchLeafHash, dispatchTreeFromHashes, signedSafeTxHash,
} from "./signed.js";
import { crossecuteGuardAbi, signedTransmitterAbi } from "./signedAbi.js";

const leafPublished = crossecuteGuardAbi.find((entry) => entry.name === "LeafPublished")!;
const registrationPublished = crossecuteGuardAbi.find((entry) => entry.name === "RootRegistrationPublished")!;
const registerRootSelector = toFunctionSelector(
  signedTransmitterAbi.find((entry) => entry.name === "registerRoot")!,
);

/** `leaf` is absent when the published bytes are not an execution leaf. */
export type PublishedLeaf = { bytes: Hex; hash: Hex; leaf?: ExecutionLeaf };
export type LeafPublication = {
  root: Hex;
  /** Publication order. */
  leaves: readonly PublishedLeaf[];
  blockNumber: bigint;
  /** Of the publication's first leaf. */
  logIndex: number;
};
export type PublishedRegistration = {
  /** The signed `registerRoot` transaction with the nested approvals its signatures need. */
  evidence: SafeTxEvidence;
  safeTxHash: Hex;
  blockNumber: bigint;
  logIndex: number;
};
/** The arguments of `relayLeafCalldata` and `submitLeafCalldata`. */
export type DeliverableLeaf = {
  root: Hex;
  leafHash: Hex;
  leaf: ExecutionLeaf;
  proof: readonly Hex[];
  evidence: SafeTxEvidence;
};
export type RegistrationQuery = {
  /** The signed transmitter on the source chain. Its owner is the registering Safe. */
  transmitter: Address;
  root: Hex;
  /**
   * The graph the signatures must satisfy: for delivery to a receiver, the one it selects,
   * `graph(selection().authorityHash)`.
   */
  authority: AuthorityGraph;
};

function leafOrNone(bytes: Hex): ExecutionLeaf | undefined {
  try {
    return decodeExecutionLeaf(bytes);
  } catch {
    return undefined;
  }
}

/** The checks a transmitter and a receiver make of a signed `registerRoot` call. */
function requireRegistrationCall(safeTx: SignedSafeTx["safeTx"], transmitter: Address, root: Hex): void {
  const { to, value, data, operation, safeTxGas, gasPrice } = safeTx;
  if (to.toLowerCase() !== transmitter.toLowerCase()) throw new InvalidSignedEvidence(`signed target is ${to}`);
  if (operation !== 0 || value !== 0n || safeTxGas !== 0n || gasPrice !== 0n) {
    throw new InvalidSignedEvidence("not a zero-value CALL with zero safeTxGas and gasPrice");
  }
  // Trailing calldata is ignored, as the contracts' decoder ignores it.
  if (size(data) < 36 || sliceHex(data, 0, 4) !== registerRootSelector || sliceHex(data, 4, 36) !== root.toLowerCase()) {
    throw new InvalidSignedEvidence("signed calldata does not register this root");
  }
}

/** Returns the guard's approval of `messageHash` by `childSafe`, or throws `InvalidSignedEvidence`. */
export type ApprovalLookup = (childSafe: Address, messageHash: Hex) => Promise<SignedSafeTx>;

/**
 * Checks one registration record of `safe` as a signed receiver selecting `authority` does, and returns
 * the evidence to deliver with the nested approvals its signatures need.
 */
export async function requireRegistrationEvidence({ chainId, safe, transmitter, root, authority, signedSafeTx, approvalOf }: {
  chainId: bigint;
  safe: Address;
  transmitter: Address;
  root: Hex;
  authority: AuthorityGraph;
  signedSafeTx: SignedSafeTx;
  approvalOf: ApprovalLookup;
}): Promise<{ evidence: SafeTxEvidence; safeTxHash: Hex }> {
  const { safeTx, signatures } = signedSafeTx;
  requireRegistrationCall(safeTx, transmitter, root);
  const safeTxHash = signedSafeTxHash(chainId, safe, safeTx);
  const nestedApprovals = await requireSafeQuorum({
    chainId, safe, authority, digest: safeTxHash, signatures, approvalOf,
  });
  return { evidence: { signedSafeTx: { safeTx, signatures }, nestedApprovals }, safeTxHash };
}

/**
 * Reads the signed-mode evidence the guard emits and holds, checking it against contract state at
 * `blockNumber`. Use a finalized block.
 */
export class EvidenceSource extends AuthoritySource {
  /** The latest publication of `root`, rebuilt from its `LeafPublished` logs. */
  async publication(root: Hex): Promise<LeafPublication> {
    const published = await this.rpc.readContract({
      address: this.guard, abi: crossecuteGuardAbi, functionName: "isPublished", args: [root], blockNumber: this.blockNumber,
    });
    if (!published) throw new Error(`root ${root} is not published at source block ${this.blockNumber}`);
    const windows = this.logWindows(this.blockNumber, (fromBlock, toBlock) => this.rpc.getLogs({
      address: this.guard, event: leafPublished, args: { root }, fromBlock, toBlock, strict: true,
    }));
    for await (const hits of windows) {
      const logs = [...hits].sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);
      // Each `publishLeaves` call numbers its leaves from zero.
      const publications: (typeof logs)[] = [];
      for (const log of logs) {
        if (log.args.index === 0n) publications.push([]);
        const current = publications.at(-1);
        if (!current || log.args.index !== BigInt(current.length)) {
          throw new Error(`RPC history is missing leaves published under ${root}`);
        }
        current.push(log);
      }
      return publications.map((publication) => {
        const leaves = publication.map(({ args: { leafHash, leaf: bytes } }): PublishedLeaf => {
          const hash = dispatchLeafHash(bytes);
          if (hash !== leafHash.toLowerCase()) throw new Error(`published leaf hash mismatch under ${root}`);
          return { bytes, hash, leaf: leafOrNone(bytes) };
        });
        if (dispatchTreeFromHashes(leaves.map(({ hash }) => hash)).root !== root.toLowerCase()) {
          throw new Error(`published leaves do not rebuild root ${root}`);
        }
        const [{ blockNumber, logIndex }] = publication;
        return { root, leaves, blockNumber, logIndex };
      }).at(-1)!;
    }
    throw new Error(`RPC history is missing ${leafPublished.name} for ${root}`);
  }

  /** The guard's cached `signMessage` approval of `messageHash` by `childSafe`, signatures unverified. */
  async approval(childSafe: Address, messageHash: Hex): Promise<SignedSafeTx> {
    try {
      const approval = await this.rpc.readContract({
        address: this.guard, abi: crossecuteGuardAbi, functionName: "getApproval", args: [childSafe, messageHash],
        blockNumber: this.blockNumber,
      });
      return approval as SignedSafeTx;
    } catch (error) {
      if (!isContractRevert(error)) throw error;
      throw new InvalidSignedEvidence(
        `the guard has no approval of ${messageHash} by ${childSafe} at source block ${this.blockNumber}`, { cause: error },
      );
    }
  }

  /** The Safe that owns the transmitter, which must hold the registration of the root. */
  protected async registrationOwner({ transmitter, root }: RegistrationQuery): Promise<Address> {
    const at = { address: transmitter, abi: signedTransmitterAbi, blockNumber: this.blockNumber } as const;
    const [safe, registered] = await Promise.all([
      this.rpc.readContract({ ...at, functionName: "owner" }),
      this.rpc.readContract({ ...at, functionName: "isRootRegistered", args: [root] }),
    ]);
    if (!registered) {
      throw new Error(`root ${root} is not registered on ${transmitter} at source block ${this.blockNumber}`);
    }
    return safe;
  }

  /** The approval sources to try, in order, for a registration recorded at `recordBlock`. */
  protected approvalLookups(_recordBlock: bigint): readonly ApprovalLookup[] {
    return [(childSafe, messageHash) => this.approval(childSafe, messageHash)];
  }

  /**
   * The newest `RootRegistrationPublished` of the transmitter's owner that signs `registerRoot(root)` for
   * this transmitter and carries a quorum of `authority`. The transmitter must hold the registration.
   */
  async registration(query: RegistrationQuery): Promise<PublishedRegistration> {
    const { transmitter, root, authority } = query;
    const safe = await this.registrationOwner(query);
    const rejected: string[] = [];
    const windows = this.logWindows(this.blockNumber, (fromBlock, toBlock) => this.rpc.getLogs({
      address: this.guard, event: registrationPublished, args: { safe, root }, fromBlock, toBlock, strict: true,
    }));
    for await (const hits of windows) {
      const logs = [...hits].sort((a, b) => Number(b.blockNumber - a.blockNumber) || b.logIndex - a.logIndex);
      for (const { args: { signedSafeTx }, blockNumber, logIndex } of logs) {
        const reasons = new Set<string>();
        for (const approvalOf of this.approvalLookups(blockNumber)) {
          try {
            const checked = await requireRegistrationEvidence({
              chainId: this.chainId, safe, transmitter, root, authority, signedSafeTx: signedSafeTx as SignedSafeTx, approvalOf,
            });
            return { ...checked, blockNumber, logIndex };
          } catch (error) {
            if (!(error instanceof InvalidSignedEvidence)) throw error;
            reasons.add(error.message);
          }
        }
        rejected.push(`block ${blockNumber} log ${logIndex}: ${[...reasons].join(", ")}`);
      }
    }
    if (!rejected.length) throw new Error(`RPC history is missing ${registrationPublished.name} for ${safe} at ${root}`);
    throw new InvalidSignedEvidence(`no usable registration of ${root}: ${rejected.join("; ")}`);
  }

  /** One leaf with its proof and registration, recovered from the guard alone. */
  async deliverableLeaf({ leafHash, ...query }: RegistrationQuery & { leafHash: Hex }): Promise<DeliverableLeaf> {
    const { leaves } = await this.publication(query.root);
    const index = leaves.findIndex(({ hash }) => hash === leafHash.toLowerCase());
    if (index < 0) throw new Error(`no leaf ${leafHash} under root ${query.root}`);
    const { leaf, hash } = leaves[index];
    if (!leaf) throw new Error(`published leaf ${leafHash} is not an execution leaf`);
    const { evidence } = await this.registration(query);
    const proof = dispatchTreeFromHashes(leaves.map(({ hash }) => hash)).proofs[index];
    return { root: query.root, leafHash: hash, leaf, proof, evidence };
  }
}
