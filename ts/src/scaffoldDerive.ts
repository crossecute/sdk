import { type Address, type Hex, type PublicClient, getAddress, size, sliceHex, zeroHash } from "viem";
import { authorityRelayBatchEnvelope, buildAuthorityRelayProposal } from "./authorityRelay.js";
import { encodeBootstrap, encodeCalls, encodeEvmChain } from "./encoding.js";
import { requireMerklePackage } from "./merkle.js";
import { safeAbi } from "./safeAbi.js";
import { type SafeTx, type SafeTxEnvelope } from "./safeTx.js";
import { type AuthorityRelayInput, type ScaffoldInput, type SignedBootstrapInput, type SignedSendInput } from "./scaffoldInput.js";
import {
  type SafeTxEvidence, authorityGraphHash, bootstrapCalldataSigned, encodeBootstrapBodySigned, registerRootCalldata,
  requireAuthorityGraph, sendMessageCalldataSigned, signedDispatchTx,
} from "./signed.js";
import { signedTransmitterAbi, sourceAuthorityGuardAbi } from "./signedAbi.js";

/** The Safe version signed dispatch requires (`ProposalScript.SIGNED_SAFE_VERSION`). */
export const SIGNED_SAFE_VERSION = "1.5.0";

/** The input, the Safe transaction the kind's script derives from it, and the Safe's version at that block. */
export type ScaffoldProposal = { input: ScaffoldInput; envelope: SafeTxEnvelope; safeVersion: string };

/* ============================ derivation (RPC) ============================ */

export type ScaffoldRpc = Pick<PublicClient, "readContract" | "getBalance">;

/** Safe's `GuardManager.GUARD_STORAGE_SLOT`, as `GuardDiscovery` reads it. */
const GUARD_STORAGE_SLOT = 0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8n;

/** `ProposalScript._topUp`: what the transmitter needs on top of its balance for `fee` plus the buffer. */
export function feeTopUp(fee: bigint, bufferBps: bigint, balance: bigint): bigint {
  const needed = fee + fee * bufferBps / 10_000n;
  return needed > balance ? needed - balance : 0n;
}

/** `ProposalScript._quoteEvidence`: `threshold` 65-byte signatures with zero `r` and `s` and `v = 27`. */
export function quoteEvidence(safeTx: SafeTx, threshold: bigint): SafeTxEvidence {
  const signatures = `0x${`${"00".repeat(64)}1b`.repeat(Number(threshold))}` as Hex;
  return { signedSafeTx: { safeTx, signatures }, nestedApprovals: [] };
}

/** The Safe's installed transaction guard, as `GuardDiscovery.transactionGuard` reads it. */
export async function safeGuard(rpc: Pick<PublicClient, "readContract">, safe: Address, blockNumber: bigint): Promise<Address> {
  const slot = await rpc.readContract({ address: safe, abi: safeAbi, functionName: "getStorageAt", args: [GUARD_STORAGE_SLOT, 1n], blockNumber });
  if (size(slot) !== 32 || BigInt(sliceHex(slot, 0, 12)) !== 0n) throw new Error(`Safe ${safe} has a malformed guard slot`);
  const guard = getAddress(sliceHex(slot, 12));
  if (BigInt(guard) === 0n) throw new Error(`Safe ${safe} has no guard`);
  return guard;
}

async function signedSendEnvelope(rpc: ScaffoldRpc, input: SignedSendInput, blockNumber: bigint): Promise<SafeTxEnvelope> {
  const { chainId, safe, nonce, transmitter } = input;
  const recipient = await rpc.readContract({
    address: transmitter, abi: signedTransmitterAbi, functionName: "recipientOn", args: [input.destinationChainId], blockNumber,
  });
  const data = sendMessageCalldataSigned(recipient, encodeCalls(input.calls), input.attributes);
  const unpaid = signedDispatchTx(chainId, safe, transmitter, nonce, data);
  const threshold = await rpc.readContract({ address: safe, abi: safeAbi, functionName: "getThreshold", blockNumber });
  const fee = await rpc.readContract({
    address: transmitter, abi: signedTransmitterAbi, functionName: "quoteMessageSigned",
    args: [quoteEvidence(unpaid.tx, threshold)], blockNumber, account: safe,
  });
  const balance = await rpc.getBalance({ address: transmitter, blockNumber });
  return signedDispatchTx(chainId, safe, transmitter, nonce, data, feeTopUp(fee, input.feeBufferBps, balance));
}

async function signedBootstrapEnvelope(rpc: ScaffoldRpc, input: SignedBootstrapInput, blockNumber: bigint): Promise<SafeTxEnvelope> {
  const { chainId, safe, nonce, transmitter, authority, attributes } = input;
  const guard = await safeGuard(rpc, safe, blockNumber);
  const selection = await rpc.readContract({ address: guard, abi: sourceAuthorityGuardAbi, functionName: "selection", args: [safe], blockNumber });
  if (selection.authorityHash === zeroHash) throw new Error(`Safe ${safe} has not activated its authority`);
  if (authorityGraphHash(chainId, authority) !== selection.authorityHash) throw new Error("the graph is not the guard's selected graph");
  const body = { guard, updateHead: selection.updateHead, authority, setupCalls: encodeCalls(input.setupCalls) };
  const identifier = encodeEvmChain(input.destinationChainId);
  const data = bootstrapCalldataSigned(identifier, body, safe, attributes);
  const fee = await rpc.readContract({
    address: transmitter, abi: signedTransmitterAbi, functionName: "quoteBootstrap",
    args: [encodeBootstrap(identifier, encodeBootstrapBodySigned(body, safe)), attributes], blockNumber, account: safe,
  });
  const balance = await rpc.getBalance({ address: transmitter, blockNumber });
  return signedDispatchTx(chainId, safe, transmitter, nonce, data, feeTopUp(fee, input.feeBufferBps, balance));
}

async function authorityRelayEnvelope(rpc: ScaffoldRpc, input: AuthorityRelayInput, blockNumber: bigint): Promise<SafeTxEnvelope> {
  const { chainId, safe, nonce, multicall, relays } = input;
  if (multicall === undefined ? relays.length !== 1 : relays.length === 0) {
    throw new Error("a relay without multicall carries exactly one receiver, a batch at least one");
  }
  const receivers = new Set(relays.map((r) => `${r.destinationChainId}:${r.receiver.toLowerCase()}`));
  if (receivers.size !== relays.length) throw new Error("batch must have at most one successor per receiver");
  const envelopes = await Promise.all(relays.map((r) => buildAuthorityRelayProposal({
    rpc, chainId, safe, nonce, transmitter: r.transmitter, recipient: r.recipient, attributes: r.attributes,
    update: { bytes: r.submission }, blockNumber, quoteAccount: multicall ?? safe,
  })));
  return multicall === undefined ? envelopes[0] : authorityRelayBatchEnvelope(multicall, envelopes);
}

/**
 * Derives the Safe transaction the kind's script derives from `input` at `blockNumber` on the Safe's
 * chain, reading the same chain state. The script also checks state this function does not (each
 * transmitter against the registry, the signed conduit's owner, guard publication and registration, the
 * relayed update's predecessor, destination selections); run it before committing.
 */
export async function scaffoldProposal(rpc: ScaffoldRpc, input: ScaffoldInput, blockNumber: bigint): Promise<ScaffoldProposal> {
  const [safeVersion, current] = await Promise.all([
    rpc.readContract({ address: input.safe, abi: safeAbi, functionName: "VERSION", blockNumber }),
    rpc.readContract({ address: input.safe, abi: safeAbi, functionName: "nonce", blockNumber }),
  ]);
  if (input.nonce < current) throw new Error(`Safe nonce ${input.nonce} is spent: the Safe is at ${current}`);
  if (input.kind !== "authority-relay" && safeVersion !== SIGNED_SAFE_VERSION) {
    throw new Error(`signed dispatch needs Safe ${SIGNED_SAFE_VERSION}, not ${safeVersion}`);
  }
  let envelope: SafeTxEnvelope;
  switch (input.kind) {
    case "signed-send": envelope = await signedSendEnvelope(rpc, input, blockNumber); break;
    case "register-root":
      requireMerklePackage(input.merkle);
      envelope = signedDispatchTx(input.chainId, input.safe, input.transmitter, input.nonce, registerRootCalldata(input.merkle.root));
      break;
    case "signed-bootstrap":
      requireAuthorityGraph(input.authority, input.safe);
      envelope = await signedBootstrapEnvelope(rpc, input, blockNumber);
      break;
    case "authority-relay": envelope = await authorityRelayEnvelope(rpc, input, blockNumber); break;
  }
  return { input, envelope, safeVersion };
}
