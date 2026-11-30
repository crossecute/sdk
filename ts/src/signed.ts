import { ISignedTransmitterAbi } from "@crossecute/protocol/abi";
import {
  type AbiParameter, type Address, type ContractFunctionArgs, type Hex, concat, decodeAbiParameters, encodeAbiParameters,
  encodeFunctionData, keccak256, stringToHex, zeroAddress, hashTypedData, zeroHash,
} from "viem";
import { encodeBootstrap } from "./encoding.js";
import { type SafeTx, type SafeTxEnvelope, safeTxHashes } from "./safeTx.js";
import { signedTransmitterAbi, signedReceiverAbi, crossecuteGuardAbi, safeBatchExecutorAbi } from "./signedAbi.js";

export const WIRE_STANDALONE = 1n;
export const WIRE_MERKLE = 2n;
/** Leading word of an authority submission. */
export const WIRE_AUTHORITY = 3n;
/** Immediate owners allowed per Safe in a selected graph. */
export const MAX_SAFE_OWNERS = 16;

export type SafeOwner = { owner: Address; kind: 0 | 1 };
export type SafeAuthorityRecord = { safe: Address; threshold: bigint; owners: readonly SafeOwner[] };
export type SignedSafeTx = { safeTx: SafeTx; signatures: Hex };
export type NestedSafeApproval = { childSafe: Address; messageHash: Hex; approval: SignedSafeTx };
export type SafeTxEvidence = { signedSafeTx: SignedSafeTx; nestedApprovals: readonly NestedSafeApproval[] };
export type ExecutionLeaf = ContractFunctionArgs<typeof ISignedTransmitterAbi, "payable", "relayLeaf">[1];
/** `position` is zero for the root and the selected update head of that Safe for every descendant. */
export type AuthorityNode = { record: SafeAuthorityRecord; position: Hex };
/** Nodes in canonical depth-first order; `nodes[0]` is the owner Safe. */
export type AuthorityGraph = { nodes: readonly AuthorityNode[] };
/** `setupCalls` is `abi.encode(Call[])`, as `encodeCalls` returns it. */
export type SignedBootstrap = { guard: Address; updateHead: Hex; authority: AuthorityGraph; setupCalls: Hex };

// Take tuple definitions from the pinned protocol ABI; no independent copy of nested ABI layouts.
// Lookups are by member name and fail at import if a resync renames one; encoders that pass values
// positionally rely on the member order that ts/test/protocolRelease.test.ts asserts.
type AbiNode = AbiParameter & { components?: readonly AbiNode[] };
function member(parent: readonly AbiNode[] | undefined, name: string, of: string): AbiNode {
  const found = parent?.find((p) => p.name === name);
  if (!found) throw new Error(`pinned protocol ABI: ${of} has no member "${name}"; resync with scripts/sync-protocol.py`);
  return found;
}
function abiFunction(abi: readonly { type: string; name?: string }[], name: string) {
  const f = abi.find((x) => x.type === "function" && x.name === name) as { inputs: readonly AbiNode[]; outputs: readonly AbiNode[] } | undefined;
  if (!f) throw new Error(`pinned protocol ABI has no function "${name}"; resync with scripts/sync-protocol.py`);
  return f;
}
const relay = abiFunction(signedTransmitterAbi, "relayLeaf");
const evidenceType = member(relay.inputs, "registrationEvidence", "relayLeaf");
const executionType = member(relay.inputs, "leaf", "relayLeaf");
if (!executionType.components) throw new Error("pinned protocol ABI: relayLeaf leaf is not a tuple; resync with scripts/sync-protocol.py");
const executionFields = executionType.components;
const graphOutputs = abiFunction(signedReceiverAbi, "graph").outputs;
if (graphOutputs.length !== 1 || graphOutputs[0].type !== "tuple") throw new Error("pinned protocol ABI: graph must return one AuthorityGraph tuple; resync with scripts/sync-protocol.py");
const graphType = graphOutputs[0];
const nodeType = member(graphType.components, "nodes", "AuthorityGraph");
const recordType = member(nodeType.components, "record", "AuthorityNode");
const GRAPH_DOMAIN = keccak256(stringToHex("Crossecute.AuthorityGraph.v1"));
const bootstrapType = [{ type: "tuple", components: [
  { name: "guard", type: "address" }, { name: "updateHead", type: "bytes32" },
  { name: "authority", type: "bytes" }, { name: "setupCalls", type: "bytes" },
] }] as const;

/** The guard publishes encoded fields, not abi.encode(struct), for each leaf. */
export function encodeExecutionLeaf(leaf: ExecutionLeaf): Hex {
  return encodeAbiParameters(executionFields, [leaf.destination, leaf.nonce, leaf.validAfter, leaf.deadline, leaf.calls, leaf.attributes]);
}
/** Inverse of `encodeExecutionLeaf`. Throws on bytes that are not its exact output, which no relay can deliver. */
export function decodeExecutionLeaf(bytes: Hex): ExecutionLeaf {
  const [destination, nonce, validAfter, deadline, calls, attributes] = decodeAbiParameters(executionFields, bytes) as
    [Hex, bigint, bigint, bigint, Hex, readonly Hex[]];
  const leaf: ExecutionLeaf = { destination, nonce, validAfter, deadline, calls, attributes };
  if (encodeExecutionLeaf(leaf) !== bytes.toLowerCase()) throw new Error("noncanonical execution leaf");
  return leaf;
}
export function dispatchLeafHash(encodedFields: Hex): Hex { return keccak256(keccak256(encodedFields)); }
export function executionLeafHash(leaf: ExecutionLeaf): Hex { return dispatchLeafHash(encodeExecutionLeaf(leaf)); }
/** Replay identity intentionally excludes delivery attributes, matching DispatchLeaves.executionId. */
export function executionId(leaf: ExecutionLeaf): Hex {
  return dispatchLeafHash(encodeAbiParameters(executionFields.slice(0, 5), [leaf.destination, leaf.nonce, leaf.validAfter, leaf.deadline, leaf.calls]));
}
function pair(a: Hex, b: Hex): Hex {
  return keccak256(concat(BigInt(a) < BigInt(b) ? [a, b] : [b, a]));
}
/** Preserves publication order. Odd final nodes move up unchanged; leaves are never sorted. */
export function dispatchTree(leaves: readonly Hex[]): { root: Hex; hashes: Hex[]; proofs: Hex[][] } {
  return dispatchTreeFromHashes(leaves.map(dispatchLeafHash));
}
/** The same tree over leaf hashes already computed with `dispatchLeafHash`. */
export function dispatchTreeFromHashes(hashes: readonly Hex[]): { root: Hex; hashes: Hex[]; proofs: Hex[][] } {
  if (!hashes.length) throw new Error("no leaves");
  const levels = [[...hashes]];
  while (levels.at(-1)!.length > 1) {
    const level = levels.at(-1)!;
    const next: Hex[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? pair(level[i], level[i + 1]) : level[i]);
    levels.push(next);
  }
  return { root: levels.at(-1)![0], hashes: [...hashes], proofs: hashes.map((_, index) => {
    const proof: Hex[] = [];
    for (const level of levels.slice(0, -1)) {
      const sibling = index ^ 1;
      if (sibling < level.length) proof.push(level[sibling]);
      index = Math.floor(index / 2);
    }
    return proof;
  }) };
}
export function verifyDispatchProof(hash: Hex, proof: readonly Hex[], root: Hex): boolean {
  return proof.reduce(pair, hash).toLowerCase() === root.toLowerCase();
}

/** `abi.encode(AuthorityGraph)`, the `authority` field of a bootstrap. */
export function encodeAuthorityGraph(graph: AuthorityGraph): Hex {
  return encodeAbiParameters([graphType], [graph]);
}
/** Inverse of `encodeAuthorityGraph`, refusing any other encoding. The graph's shape is not checked. */
export function decodeAuthorityGraph(bytes: Hex): AuthorityGraph {
  const [graph] = decodeAbiParameters([graphType], bytes) as unknown as [AuthorityGraph];
  if (encodeAuthorityGraph(graph) !== bytes.toLowerCase()) throw new Error("noncanonical authority graph");
  return graph;
}
/** `AuthorityUpdateEncoding.recordHash`. */
export function authorityRecordHash(record: SafeAuthorityRecord): Hex {
  return keccak256(encodeAbiParameters([recordType], [record]));
}
/**
 * `AuthorityUpdateEncoding.graphHash`: the value the guard stores as `selection(safe).authorityHash` and
 * a bootstrap must match. It covers each node's record hash and position, and the source chain.
 */
export function authorityGraphHash(sourceChainId: bigint, graph: AuthorityGraph): Hex {
  const entries = graph.nodes.map((n) => [authorityRecordHash(n.record), n.position] as const);
  return keccak256(encodeAbiParameters(
    [{ type: "bytes32" }, { type: "uint256" }, { type: "tuple[]", components: [{ type: "bytes32" }, { type: "bytes32" }] }],
    [GRAPH_DOMAIN, sourceChainId, entries],
  ));
}
/**
 * Offline form of the receiver's bootstrap shape checks: the root is `root` at position zero, descendants
 * carry nonzero positions, every Safe has at most 16 distinct owners and a valid threshold, owner kinds are
 * consistent, and nodes are the first-visit depth-first traversal from the root with no cycle, duplicate or
 * unreachable node. Positions are not checked against any guard.
 */
export function requireAuthorityGraph(graph: AuthorityGraph, root: Address): void {
  const { nodes } = graph;
  if (!nodes.length || nodes[0].record.safe.toLowerCase() !== root.toLowerCase()) throw new Error("wrong authority root");
  if (nodes[0].position !== zeroHash) throw new Error("root position not zero");
  if (nodes.slice(1).some((n) => n.position === zeroHash)) throw new Error("unproven descendant position");
  const records = nodes.map((n) => n.record);
  const bySafe = new Map(records.map((r) => [r.safe.toLowerCase(), r]));
  if (bySafe.size !== records.length) throw new Error("duplicate authority record");
  const visited = new Set<string>(), open = new Set<string>();
  let index = 0;
  function visit(safe: Address): void {
    const key = safe.toLowerCase();
    if (open.has(key)) throw new Error("authority cycle");
    if (visited.has(key)) return;
    const r = bySafe.get(key);
    if (!r) throw new Error("missing authority record");
    if (records[index++] !== r) throw new Error("noncanonical authority order");
    if (r.owners.length > MAX_SAFE_OWNERS) throw new Error("too many owners");
    if (r.threshold < 1n || r.threshold > BigInt(r.owners.length)) throw new Error("invalid threshold");
    visited.add(key); open.add(key);
    const owners = new Set<string>();
    for (const o of r.owners) {
      const owner = o.owner.toLowerCase();
      if (BigInt(owner) <= 1n || owner === key || owners.has(owner)) throw new Error("invalid owner");
      owners.add(owner);
      if (o.kind === 1) visit(o.owner);
      else if (o.kind !== 0 || bySafe.has(owner)) throw new Error("invalid owner kind");
    }
    open.delete(key);
  }
  visit(root);
  if (visited.size !== records.length) throw new Error("unreachable authority record");
}
/** Safe child-domain hash approved by SignMessageLib. `message` is the original message bytes. */
export function safeMessageHash(chainId: bigint, childSafe: Address, message: Hex): Hex {
  return hashTypedData({ domain: { chainId, verifyingContract: childSafe }, primaryType: "SafeMessage", types: { SafeMessage: [{ name: "message", type: "bytes" }] }, message: { message } });
}

/** The Safe transaction hash of ABI-decoded evidence, whose `operation` is not yet narrowed to CALL or DELEGATECALL. */
export function signedSafeTxHash(chainId: bigint, safe: Address, tx: Omit<SafeTx, "operation"> & { operation: number }): Hex {
  const { operation } = tx;
  if (operation !== 0 && operation !== 1) throw new Error("invalid operation in signed Safe transaction");
  return safeTxHashes({ chainId, safe, tx: { ...tx, operation } }).safeTxHash;
}

/** Exact provider wire bytes; supplying evidence does not verify signatures or fetch cached approvals. */
export function encodeStandaloneWire(evidence: SafeTxEvidence): Hex {
  return encodeAbiParameters([{ type: "uint256" }, evidenceType], [WIRE_STANDALONE, evidence]);
}
export function encodeMerkleWire(evidence: SafeTxEvidence, leaf: ExecutionLeaf, proof: readonly Hex[]): Hex {
  return encodeAbiParameters([{ type: "uint256" }, ...relay.inputs], [WIRE_MERKLE, evidence, leaf, proof]);
}
/**
 * `abi.encode(SignedBootstrap(guard, updateHead, abi.encode(graph), setupCalls))`. The graph must be the
 * guard's selected graph for `updateHead`; the transmitter checks its hash against the guard and the
 * receiver checks its shape. `owner` is the conduit's owner Safe and must be the graph's root, since the
 * receiver requires its root to be the owner.
 */
export function encodeBootstrapBodySigned(body: SignedBootstrap, owner: Address): Hex {
  if (body.updateHead === zeroHash) throw new Error("zero update head");
  requireAuthorityGraph(body.authority, owner);
  return encodeAbiParameters(bootstrapType, [{ ...body, authority: encodeAuthorityGraph(body.authority) }]);
}
/** `bootstrap(payload, attributes)` for a signed transmitter, with `Payload.encodeBootstrap`'s payload. */
export function bootstrapCalldataSigned(destinationChainIdentifier: Hex, body: SignedBootstrap, owner: Address, attributes: readonly Hex[]): Hex {
  return encodeFunctionData({ abi: signedTransmitterAbi, functionName: "bootstrap", args: [encodeBootstrap(destinationChainIdentifier, encodeBootstrapBodySigned(body, owner)), attributes] });
}
export function sendMessageCalldataSigned(destination: Hex, calls: Hex, attributes: readonly Hex[]): Hex {
  if (calls === "0x") throw new Error("empty signed payload");
  return encodeFunctionData({ abi: signedTransmitterAbi, functionName: "sendMessage", args: [destination, calls, attributes] });
}
export function registerRootCalldata(root: Hex): Hex {
  return encodeFunctionData({ abi: signedTransmitterAbi, functionName: "registerRoot", args: [root] });
}
export function publishLeavesCalldata(leaves: readonly Hex[]): Hex {
  if (!leaves.length) throw new Error("no leaves");
  return encodeFunctionData({ abi: crossecuteGuardAbi, functionName: "publishLeaves", args: [leaves] });
}
export function relayLeafCalldata(evidence: SafeTxEvidence, leaf: ExecutionLeaf, proof: readonly Hex[]): Hex {
  return encodeFunctionData({ abi: signedTransmitterAbi, functionName: "relayLeaf", args: [evidence, leaf, proof] });
}
export function submitMessageCalldata(evidence: SafeTxEvidence): Hex {
  return encodeFunctionData({ abi: signedReceiverAbi, functionName: "submitMessage", args: [evidence] });
}
export function submitLeafCalldata(evidence: SafeTxEvidence, leaf: ExecutionLeaf, proof: readonly Hex[]): Hex {
  return encodeFunctionData({ abi: signedReceiverAbi, functionName: "submitLeaf", args: [evidence, leaf, proof] });
}
/** Source chain id, Safe nonce and value must fit the signed transaction's uint256 fields; the chain id is nonzero. */
export function requireSignedDispatchRange(chainId: bigint, nonce: bigint, value: bigint): void {
  if (chainId <= 0n || chainId >= 2n ** 256n) throw new Error("invalid source chain id");
  if (nonce < 0n || nonce >= 2n ** 256n || value < 0n || value >= 2n ** 256n) throw new Error("invalid Safe nonce or value");
}
/** A separately signed CALL at its own Safe nonce. Never wrap signed sends in MultiSend. */
export function signedDispatchTx(chainId: bigint, safe: Address, transmitter: Address, nonce: bigint, data: Hex, value = 0n): SafeTxEnvelope {
  requireSignedDispatchRange(chainId, nonce, value);
  return { chainId, safe, tx: { to: transmitter, value, data, nonce, operation: 0, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n, gasToken: zeroAddress, refundReceiver: zeroAddress } };
}
/** Atomic source submission of separately signed Safe transactions, in consecutive nonce order per Safe. */
export function safeBatchCalldata(executions: readonly { envelope: SafeTxEnvelope; signatures: Hex }[]): Hex {
  if (!executions.length) throw new Error("no executions");
  const next = new Map<string, bigint>();
  const chain = executions[0].envelope.chainId;
  const entries = executions.map(({ envelope, signatures }) => {
    if (envelope.chainId !== chain) throw new Error("mixed source chains");
    if (envelope.tx.nonce < 0n || envelope.tx.nonce >= 2n ** 256n) throw new Error("invalid Safe nonce");
    const key = envelope.safe.toLowerCase(), expected = next.get(key);
    if (expected !== undefined && envelope.tx.nonce !== expected) throw new Error("nonconsecutive Safe nonce");
    next.set(key, envelope.tx.nonce + 1n);
    const { nonce: _, ...tx } = envelope.tx;
    return { safe: envelope.safe, ...tx, signatures };
  });
  return encodeFunctionData({ abi: safeBatchExecutorAbi, functionName: "execute", args: [entries] });
}
