import type { Hex } from "viem";
import {
  type ExecutionLeaf, dispatchLeafHash, dispatchTreeFromHashes, encodeExecutionLeaf, executionId, publishLeavesCalldata,
} from "./signed.js";
import { type Codec, constant, field, list, mapped, table } from "./codec.js";

/** Version of the package layout and of the leaf, root and proof rules it records. */
export const MERKLE_PACKAGE_VERSION = 1;

/** The receiver's `nextNonce` when the plan was built. */
export type ReceiverNonce = { destination: Hex; nextNonce: bigint };
export type MerkleEntry = { leaf: ExecutionLeaf; hash: Hex; proof: readonly Hex[] };
export type MerklePackage = {
  version: typeof MERKLE_PACKAGE_VERSION;
  root: Hex;
  receiverNonces: readonly ReceiverNonce[];
  /** Publication order; the tree is defined by this order. */
  leaves: readonly MerkleEntry[];
};

const UINT256 = 2n ** 256n;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Rejects plans the receiver would refuse or that waste a root: duplicate leaves, two different
 * batches at one receiver nonce (R11), a nonce below the observed `nextNonce`, and receiver nonces
 * that are missing, repeated or unused. The same batch at one nonce with different attributes is
 * allowed, since the receiver records it by execution ID.
 */
export function requireMerklePlan(leaves: readonly ExecutionLeaf[], receiverNonces: readonly ReceiverNonce[]): void {
  planHashes(leaves, receiverNonces);
}

/** Validates the plan and returns each leaf's hash, so a caller encodes and hashes every leaf once. */
function planHashes(leaves: readonly ExecutionLeaf[], receiverNonces: readonly ReceiverNonce[]): Hex[] {
  if (!leaves.length) throw new Error("no leaves");
  const observed = new Map<string, bigint>();
  for (const { destination, nextNonce } of receiverNonces) {
    const key = destination.toLowerCase();
    if (observed.has(key)) throw new Error("duplicate receiver nonce");
    if (nextNonce < 0n || nextNonce >= UINT256) throw new Error("invalid receiver nonce");
    observed.set(key, nextNonce);
  }
  const seen = new Set<string>(), batches = new Map<string, Hex>(), served = new Set<string>();
  const hashes = leaves.map((leaf) => {
    const hash = dispatchLeafHash(encodeExecutionLeaf(leaf));
    if (seen.has(hash)) throw new Error("duplicate leaf");
    seen.add(hash);
    const key = leaf.destination.toLowerCase(), next = observed.get(key);
    if (next === undefined) throw new Error("missing receiver nonce");
    served.add(key);
    if (leaf.nonce < next) throw new Error("stale nonce");
    const slot = `${key}:${leaf.nonce}`, id = executionId(leaf), prior = batches.get(slot);
    if (prior !== undefined && prior !== id) throw new Error("conflicting nonce");
    batches.set(slot, id);
    return hash;
  });
  for (const key of observed.keys()) if (!served.has(key)) throw new Error("receiver nonce without a leaf");
  return hashes;
}

function assemble(leaves: readonly ExecutionLeaf[], receiverNonces: readonly ReceiverNonce[]): MerklePackage {
  const tree = dispatchTreeFromHashes(planHashes(leaves, receiverNonces));
  return {
    version: MERKLE_PACKAGE_VERSION,
    root: tree.root,
    receiverNonces: receiverNonces.map(({ destination, nextNonce }) => ({ destination, nextNonce })),
    leaves: leaves.map((leaf, i) => ({ leaf, hash: tree.hashes[i], proof: tree.proofs[i] })),
  };
}

/**
 * Builds the root, leaf hashes and proofs the guard's `publishLeaves` records for `leaves`, in order.
 * Hex fields come back lowercase, as `parseMerklePackage` reads them.
 */
export function buildMerklePackage(leaves: readonly ExecutionLeaf[], receiverNonces: readonly ReceiverNonce[]): MerklePackage {
  return merklePackageFromJsonObject(merklePackageToJsonObject(assemble(leaves, receiverNonces)));
}

/** Rebuilds the package from its leaves and throws unless every recorded root, hash and proof matches. */
export function requireMerklePackage(pkg: MerklePackage): void {
  if (pkg.version !== MERKLE_PACKAGE_VERSION) throw new Error(`unsupported Merkle package version ${pkg.version}`);
  const rebuilt = assemble(pkg.leaves.map(({ leaf }) => leaf), pkg.receiverNonces);
  if (!same(pkg.root, rebuilt.root)) throw new Error("root mismatch");
  rebuilt.leaves.forEach((entry, i) => {
    const recorded = pkg.leaves[i];
    if (!same(recorded.hash, entry.hash)) throw new Error(`leaf hash mismatch at ${i}`);
    if (recorded.proof.length !== entry.proof.length || recorded.proof.some((p, j) => !same(p, entry.proof[j]))) {
      throw new Error(`proof mismatch at ${i}`);
    }
  });
}

/** Calldata for the guard's permissionless `publishLeaves`, carrying the ordered encoded leaves. */
export function publishMerklePackageCalldata(pkg: MerklePackage): Hex {
  return publishLeavesCalldata(pkg.leaves.map(({ leaf }) => encodeExecutionLeaf(leaf)));
}

const leafFields = {
  destination: field.lowerBytes, nonce: field.uint, validAfter: field.uint, deadline: field.uint, calls: field.lowerBytes,
  attributes: list(field.lowerBytes),
} satisfies Record<keyof ExecutionLeaf, Codec<unknown>>;

/** Hex is written lowercase whatever its case in memory, the one form `MerklePackageJson` and the scaffold input share. */
const merklePackageCodec: Codec<MerklePackage> = table({
  version: constant(MERKLE_PACKAGE_VERSION, "Merkle package version"),
  root: field.lowerWord,
  receiverNonces: list(table({ destination: field.lowerBytes, nextNonce: field.uint })),
  leaves: list(mapped(
    table({ ...leafFields, hash: field.lowerWord, proof: list(field.lowerWord) }),
    ({ hash, proof, ...leaf }) => ({ leaf, hash, proof }),
    ({ leaf, hash, proof }) => ({ ...leaf, hash, proof }),
  )),
});

export function merklePackageToJsonObject(pkg: MerklePackage): unknown {
  return merklePackageCodec.write(pkg, "merkle");
}

/** Reads the JSON layout strictly. The result is not checked against its tree; call `requireMerklePackage`. */
export function merklePackageFromJsonObject(raw: unknown, at = "merkle"): MerklePackage {
  return merklePackageCodec.read(raw, at);
}

export function serializeMerklePackage(pkg: MerklePackage): string {
  requireMerklePackage(pkg);
  return JSON.stringify(merklePackageToJsonObject(pkg), null, 2) + "\n";
}

export function parseMerklePackage(json: string): MerklePackage {
  const pkg = merklePackageFromJsonObject(JSON.parse(json));
  requireMerklePackage(pkg);
  return pkg;
}
