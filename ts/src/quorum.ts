import { type Address, type Hex, concatHex, decodeFunctionData, getAddress, hashMessage, parseAbi, recoverAddress, size, sliceHex, toHex } from "viem";
import {
  type AuthorityGraph, type NestedSafeApproval, type SafeAuthorityRecord, type SignedSafeTx, MAX_SAFE_OWNERS,
  requireAuthorityGraph, safeMessageHash, signedSafeTxHash,
} from "./signed.js";

/** Signed evidence a receiver would reject. */
export class InvalidSignedEvidence extends Error {
  override name = "InvalidSignedEvidence";
}

/** One 65-byte entry of a Safe signature blob. `contract` is set for a contract signature (`v` = 0). */
export type SafeSignatureEntry = { r: Hex; s: Hex; v: number; contract?: { owner: Address; payload: Hex } };

const signMessageAbi = parseAbi(["function signMessage(bytes data)"]);

/**
 * The first `threshold` entries of a signature blob, as Safe reads them; bytes no entry points into are
 * ignored. A contract entry's `payload` is empty when a cached approval stands in for the signature.
 */
export function safeSignatureEntries(signatures: Hex, threshold: bigint): SafeSignatureEntry[] {
  const total = BigInt(size(signatures)), fixed = threshold * 65n;
  if (total < fixed) throw new InvalidSignedEvidence("signatures are shorter than the threshold");
  const slice = (from: bigint, length: bigint): Hex =>
    length ? sliceHex(signatures, Number(from), Number(from + length)) : "0x";
  return Array.from({ length: Number(threshold) }, (_, i) => {
    const at = BigInt(i) * 65n;
    const entry: SafeSignatureEntry = { r: slice(at, 32n), s: slice(at + 32n, 32n), v: Number(slice(at + 64n, 1n)) };
    if (entry.v !== 0) return entry;
    const offset = BigInt(entry.s);
    if (offset < fixed || offset + 32n > total) throw new InvalidSignedEvidence("malformed contract signature");
    const length = BigInt(slice(offset, 32n));
    if (length > total - offset - 32n) throw new InvalidSignedEvidence("malformed contract signature");
    const owner = getAddress(sliceHex(entry.r, 12));
    return { ...entry, contract: { owner, payload: slice(offset + 32n, length) } };
  });
}

/** The child Safe transaction hash of `approval`, which must delegatecall `signMessage` over `parentHash`. */
function approvalTxHash(chainId: bigint, childSafe: Address, parentHash: Hex, { safeTx }: SignedSafeTx): Hex {
  let message: Hex | undefined;
  try {
    [message] = decodeFunctionData({ abi: signMessageAbi, data: safeTx.data }).args;
  } catch {
    message = undefined;
  }
  if (safeTx.operation !== 1 || message?.toLowerCase() !== parentHash.toLowerCase()) {
    throw new InvalidSignedEvidence(`cached transaction of ${childSafe} does not approve ${parentHash}`);
  }
  return signedSafeTxHash(chainId, childSafe, safeTx);
}

async function signerOf(digest: Hex, { r, s, v }: SafeSignatureEntry): Promise<Address> {
  if (v !== 27 && v !== 28 && v !== 31 && v !== 32) {
    throw new InvalidSignedEvidence(v === 1 ? "approved-hash signature (v = 1)" : `unsupported signature type v = ${v}`);
  }
  // `v` 31 and 32 sign the `eth_sign` digest.
  const hash = v > 30 ? hashMessage({ raw: digest }) : digest;
  try {
    return await recoverAddress({ hash, signature: concatHex([r, s, toHex(v > 30 ? v - 4 : v, { size: 1 })]) });
  } catch {
    throw new InvalidSignedEvidence("signature does not recover");
  }
}

/** The contract entries that any threshold up to `MAX_SAFE_OWNERS` would read. */
function contractEntries(signatures: Hex): NonNullable<SafeSignatureEntry["contract"]>[] {
  // A threshold that parses includes every entry of the thresholds below it.
  for (let threshold = MAX_SAFE_OWNERS; threshold > 0; threshold--) {
    try {
      return safeSignatureEntries(signatures, BigInt(threshold)).flatMap(({ contract }) => contract ? [contract] : []);
    } catch (error) {
      if (!(error instanceof InvalidSignedEvidence)) throw error;
    }
  }
  return [];
}

/**
 * Visits every cached approval that `signatures` over `digest` could need under any graph, reading each
 * through `approvalOf`, which returns undefined when there is none. Nothing is verified. `limit` bounds the
 * contract entries followed, since unverified blobs can nest exponentially; returns false when it was reached.
 */
export async function visitNestedApprovals({ chainId, digest, signatures, approvalOf, limit }: {
  chainId: bigint;
  digest: Hex;
  signatures: Hex;
  approvalOf: (childSafe: Address, messageHash: Hex) => Promise<SignedSafeTx | undefined>;
  limit: number;
}): Promise<boolean> {
  let remaining = limit;
  async function visit(digest: Hex, signatures: Hex): Promise<boolean> {
    for (const { owner, payload } of contractEntries(signatures)) {
      if (remaining-- <= 0) return false;
      const messageHash = safeMessageHash(chainId, owner, digest);
      if (payload !== "0x") {
        if (!await visit(messageHash, payload)) return false;
        continue;
      }
      const approval = await approvalOf(owner, messageHash);
      if (!approval) continue;
      let approvalHash: Hex;
      try {
        approvalHash = approvalTxHash(chainId, owner, digest, approval);
      } catch (error) {
        if (!(error instanceof InvalidSignedEvidence)) throw error;
        continue;
      }
      if (!await visit(approvalHash, approval.signatures)) return false;
    }
    return true;
  }
  return visit(digest, signatures);
}

/**
 * Checks `safe`'s `signatures` over `digest` as a signed receiver selecting `authority` does: each Safe's
 * threshold of entries from ascending owners of the recorded kind, no `v` = 1, and each nested Safe's own
 * quorum. Returns the approvals that empty contract signatures need, each read once through `approvalOf`.
 */
export async function requireSafeQuorum({ chainId, safe, authority, digest, signatures, approvalOf }: {
  chainId: bigint;
  safe: Address;
  authority: AuthorityGraph;
  digest: Hex;
  signatures: Hex;
  approvalOf: (childSafe: Address, messageHash: Hex) => Promise<SignedSafeTx>;
}): Promise<NestedSafeApproval[]> {
  requireAuthorityGraph(authority, safe);
  const records = new Map(authority.nodes.map(({ record }) => [record.safe.toLowerCase(), record]));
  const approvals = new Map<string, NestedSafeApproval>();

  async function verify(record: SafeAuthorityRecord, digest: Hex, signatures: Hex): Promise<void> {
    // Safe's floor, which also keeps the owner list sentinel out.
    let last = 1n;
    for (const entry of safeSignatureEntries(signatures, record.threshold)) {
      const { contract } = entry;
      const signer = contract ? contract.owner : await signerOf(digest, entry);
      const kind = contract ? 1 : 0;
      if (!record.owners.some((o) => o.kind === kind && o.owner.toLowerCase() === signer.toLowerCase())) {
        throw new InvalidSignedEvidence(`${signer} is not an owner of ${record.safe}`);
      }
      if (BigInt(signer) <= last) throw new InvalidSignedEvidence(`signers of ${record.safe} are not ascending`);
      last = BigInt(signer);
      if (!contract) continue;
      const child = records.get(signer.toLowerCase())!;
      const messageHash = safeMessageHash(chainId, child.safe, digest);
      if (contract.payload !== "0x") {
        await verify(child, messageHash, contract.payload);
        continue;
      }
      const key = `${child.safe}:${messageHash}`.toLowerCase();
      const approval = approvals.get(key)?.approval ?? await approvalOf(child.safe, messageHash);
      approvals.set(key, { childSafe: child.safe, messageHash, approval });
      await verify(child, approvalTxHash(chainId, child.safe, digest, approval), approval.signatures);
    }
  }

  await verify(authority.nodes[0].record, digest, signatures);
  return [...approvals.values()];
}
