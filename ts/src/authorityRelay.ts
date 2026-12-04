import { type Address, type Hex, type PublicClient, concatHex, encodeFunctionData, getAbiItem, isAddressEqual, toFunctionSelector } from "viem";
import { type AuthoritySelection } from "./authorityProposal.js";
import { type AuthoritySource, type PublishedAuthority } from "./authoritySource.js";
import { encodeEvm } from "./encoding.js";
import { multicallAbi } from "./safeAbi.js";
import { type SafeTxEnvelope } from "./safeTx.js";
import { authorityGraphHash, signedDispatchTx } from "./signed.js";
import { signedReceiverAbi, signedTransmitterAbi } from "./signedAbi.js";

const submitAuthority = getAbiItem({ abi: signedReceiverAbi, name: "submitAuthority" });

export function submitAuthorityCalldata(update: Pick<PublishedAuthority, "bytes">): Hex {
  return concatHex([toFunctionSelector(submitAuthority), update.bytes]);
}

export function submitAuthorityBatchCalldata(updates: readonly PublishedAuthority[]): Hex {
  if (!updates.length) throw new Error("no authority successors");
  for (let i = 1; i < updates.length; i++) {
    if (updates[i].previousUpdateHash !== updates[i - 1].updateHead) throw new Error("nonconsecutive authority successors");
  }
  return encodeFunctionData({
    abi: signedReceiverAbi, functionName: "submitAuthorityBatch", args: [updates.map(({ bytes }) => bytes)],
  });
}

/** A Safe can fund and send the next provider relay with a direct CALL. */
export async function buildAuthorityRelayProposal({
  rpc, chainId, safe, nonce, transmitter, recipient, attributes, update, blockNumber, quoteAccount = safe,
}: {
  rpc: Pick<PublicClient, "readContract">;
  chainId: bigint;
  safe: Address;
  nonce: bigint;
  transmitter: Address;
  recipient: Hex;
  attributes: readonly Hex[];
  update: Pick<PublishedAuthority, "bytes">;
  blockNumber: bigint;
  quoteAccount?: Address;
}): Promise<SafeTxEnvelope> {
  const args = [recipient, update.bytes, attributes] as const;
  const value = await rpc.readContract({
    address: transmitter, abi: signedTransmitterAbi, functionName: "quoteAuthority", args, blockNumber, account: quoteAccount,
  });
  const data = encodeFunctionData({ abi: signedTransmitterAbi, functionName: "relayAuthority", args });
  return signedDispatchTx(chainId, safe, transmitter, nonce, data, value);
}

export function receiverAuthoritySelection(
  rpc: Pick<PublicClient, "readContract">, receiver: Address, blockNumber?: bigint,
): Promise<AuthoritySelection> {
  return rpc.readContract({ address: receiver, abi: signedReceiverAbi, functionName: "selection", blockNumber });
}

export async function planAuthorityCatchUp({
  source, sourceRpc, receiverRpc, safe, nonce, transmitter, receiver, destinationChainId, destinationBlock, attributes = [],
}: {
  source: AuthoritySource;
  sourceRpc: Pick<PublicClient, "readContract">;
  receiverRpc: Pick<PublicClient, "readContract">;
  safe: Address;
  nonce: bigint;
  transmitter: Address;
  receiver: Address;
  destinationChainId: bigint;
  destinationBlock: bigint;
  attributes?: readonly Hex[];
}) {
  const [selected, destination, recipient, recognized, sourceGuard] = await Promise.all([
    source.selection(safe),
    receiverAuthoritySelection(receiverRpc, receiver, destinationBlock),
    sourceRpc.readContract({
      address: transmitter, abi: signedTransmitterAbi, functionName: "recipientOn",
      args: [destinationChainId], blockNumber: source.blockNumber,
    }),
    receiverRpc.readContract({
      address: receiver, abi: signedReceiverAbi, functionName: "isSourceTransmitter",
      args: [transmitter], blockNumber: destinationBlock,
    }),
    receiverRpc.readContract({
      address: receiver, abi: signedReceiverAbi, functionName: "SOURCE_AUTHORITY_GUARD", blockNumber: destinationBlock,
    }),
  ]);
  if (!recognized || !isAddressEqual(sourceGuard, source.guard) || recipient !== encodeEvm(destinationChainId, receiver)) {
    throw new Error("transmitter and receiver route mismatch");
  }
  const updates = await source.successors(safe, destination.updateHead, selected.updateHead);
  const update = updates[0];
  if (!update) {
    if (selected.authorityHash !== destination.authorityHash) throw new Error("authority hash mismatch at the same head");
    return { status: "current" as const, destination };
  }

  // Re-plan after delivery so every proposal starts at the receiver's actual head.
  const envelope = await buildAuthorityRelayProposal({
    rpc: sourceRpc, chainId: source.chainId, safe, nonce, transmitter, recipient, attributes, update,
    blockNumber: source.blockNumber,
  });
  return {
    status: "lagging" as const, destination, updates, envelope, recipient, receiver, update, attributes,
    sourceBlock: source.blockNumber, destinationChainId, destinationBlock,
    expected: { updateHead: update.updateHead, authorityHash: authorityGraphHash(source.chainId, update.newGraph) },
  };
}

export async function authorityRelayDelivered(
  rpc: Pick<PublicClient, "readContract">, receiver: Address, expected: AuthoritySelection, blockNumber?: bigint,
): Promise<boolean> {
  const actual = await receiverAuthoritySelection(rpc, receiver, blockNumber);
  return actual.updateHead === expected.updateHead && actual.authorityHash === expected.authorityHash;
}

export type AuthorityRelayPlan = Extract<Awaited<ReturnType<typeof planAuthorityCatchUp>>, { status: "lagging" }>;

/** One independently deliverable successor per receiver. Use a CALL-based value multicall. */
export async function buildAuthorityRelayBatch(
  plans: readonly AuthorityRelayPlan[], multicall: Address, rpc: Pick<PublicClient, "readContract">,
): Promise<SafeTxEnvelope> {
  if (!plans.length) throw new Error("no authority relay plans");
  const { envelope, sourceBlock } = plans[0];
  const { chainId, safe, tx: { nonce } } = envelope;
  const receivers = new Set<string>();
  for (const plan of plans) {
    const { envelope: next } = plan;
    if (next.chainId !== chainId || !isAddressEqual(next.safe, safe) || next.tx.nonce !== nonce ||
        plan.sourceBlock !== sourceBlock) throw new Error("relay proposals must share a source Safe, nonce and block");
    const key = `${plan.destinationChainId}:${plan.receiver.toLowerCase()}`;
    if (receivers.has(key)) throw new Error("batch must have at most one successor per receiver");
    receivers.add(key);
  }
  const relays = [];
  for (const { envelope: { tx }, recipient, attributes, update } of plans) {
    relays.push(await buildAuthorityRelayProposal({
      rpc, chainId, safe, nonce, transmitter: tx.to, recipient, attributes, update,
      blockNumber: sourceBlock, quoteAccount: multicall,
    }));
  }
  return authorityRelayBatchEnvelope(multicall, relays);
}

/**
 * One Safe CALL to Multicall3's `aggregate3Value` carrying each relay's call and value, none allowed to
 * fail. Each relay must have been quoted with `quoteAccount: multicall` and share the Safe, chain and nonce.
 */
export function authorityRelayBatchEnvelope(multicall: Address, relays: readonly SafeTxEnvelope[]): SafeTxEnvelope {
  if (!relays.length) throw new Error("no authority relay plans");
  const { chainId, safe, tx: { nonce } } = relays[0];
  if (relays.some((r) => r.chainId !== chainId || !isAddressEqual(r.safe, safe) || r.tx.nonce !== nonce)) {
    throw new Error("relay proposals must share a source Safe, nonce and block");
  }
  const calls = relays.map(({ tx }) => ({ target: tx.to, value: tx.value, callData: tx.data, allowFailure: false }));
  const total = relays.reduce((sum, { tx }) => sum + tx.value, 0n);
  const data = encodeFunctionData({ abi: multicallAbi, functionName: "aggregate3Value", args: [calls] });
  return signedDispatchTx(chainId, safe, multicall, nonce, data, total);
}
