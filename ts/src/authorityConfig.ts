import { type Hex, type PublicClient, isAddressEqual } from "viem";
import { type AuthorityAction, type AuthorityProposal, prepareAuthorityExecution } from "./authorityProposal.js";
import { saveAuthoritySubmission, loadAuthoritySubmission } from "./authoritySave.js";
import { AuthoritySource, planAuthorityProposal, rebuildAuthorityProposal } from "./authoritySource.js";
import { type Codec, calls, constant, field, list, optional, table } from "./codec.js";
import { type Call } from "./encoding.js";
import { object, text, word } from "./json.js";
import { type SafeQueue } from "./safeQueue.js";
import { parseSafeTxFields, safeTxHashes, serializeSafeTxFields } from "./safeTx.js";
import { safeGuard } from "./scaffoldDerive.js";
import { authorityGraph, rpcEnv } from "./scaffoldKinds.js";
import { type NestedSafeApproval } from "./signed.js";

/** What `crossecute authority` reads from the source chain. */
export type AuthorityClient = Pick<PublicClient, "getChainId" | "getBlockNumber" | "readContract" | "getLogs" | "call">;
export type AuthorityClients = (rpcEnv: string) => AuthorityClient;

/** `{"kind": "activate" | "select"}`, or `{"kind": "ownership", "multiSend", "mutations"}`. Read only. */
const action: Codec<AuthorityAction> = {
  read(v, at) {
    const kind = text(object(v, ["kind"], at, ["multiSend", "mutations"]).kind, `${at}.kind`);
    if (kind === "ownership") {
      return table({ kind: constant(kind, "action"), multiSend: field.checksummed, mutations: list(field.lowerBytes) }).read(v, at);
    }
    if (kind === "activate" || kind === "select") return table({ kind: constant(kind, "action") }).read(v, at);
    throw new Error(`${at}.kind: not activate, select or ownership`);
  },
  write: (v) => v,
};

const configCodec = table({
  rpcEnv, chainId: field.uint, safe: field.checksummed, nonce: field.uint, guardFromBlock: field.uint,
  multicall: field.checksummed, newGraph: authorityGraph, action, logRange: optional(field.uint),
});

/**
 * `crossecute authority`'s config: the source chain and Safe, the proposal's nonce, new graph and action, and
 * the Multicall3 that runs the staged execution. The guard is the Safe's installed transaction guard.
 */
export type AuthorityConfig = ReturnType<typeof configCodec.read>;

export const parseAuthorityConfig = (value: unknown): AuthorityConfig => configCodec.read(value, "config");

const safeTx = { read: parseSafeTxFields, write: serializeSafeTxFields } as Codec<NestedSafeApproval["approval"]["safeTx"]>;
const signaturesCodec = table({
  version: constant("1", "signatures version"),
  safeTxHash: field.lowerWord,
  signatures: field.lowerBytes,
  nestedApprovals: list(table({
    childSafe: field.checksummed, messageHash: field.lowerWord,
    approval: table({ safeTx, signatures: field.lowerBytes }),
  })),
  liveSignatures: optional(field.lowerBytes),
});

/**
 * Signatures for one authority update. `signatures` and `nestedApprovals` are the portable evidence the guard
 * publishes and receivers verify; `liveSignatures` is used only when the live Safe rejects `signatures`.
 */
export type AuthoritySignatures = ReturnType<typeof signaturesCodec.read>;

export const parseAuthoritySignatures = (json: string): AuthoritySignatures => signaturesCodec.read(JSON.parse(json), "signatures");
export const serializeAuthoritySignatures = (s: AuthoritySignatures): string =>
  JSON.stringify(signaturesCodec.write(s, "signatures"), null, 2) + "\n";

/** The `{target, value, data}` JSON `prepare` and `resend` print. */
export const serializeCall = (call: Call): string => JSON.stringify((calls.write([call], "call") as unknown[])[0], null, 2);

async function sourceFor(config: AuthorityConfig, rpcFor: AuthorityClients) {
  const rpc = rpcFor(config.rpcEnv);
  const chainId = BigInt(await rpc.getChainId());
  if (chainId !== config.chainId) throw new Error(`${config.rpcEnv} serves chain ${chainId}, not ${config.chainId}`);
  const blockNumber = await rpc.getBlockNumber({ cacheTime: 0 });
  const guard = await safeGuard(rpc, config.safe, blockNumber);
  return { rpc, source: new AuthoritySource(rpc, chainId, guard, blockNumber, config.guardFromBlock, config.logRange) };
}

/**
 * `crossecute authority plan <config>`: the config's proposal, planned at the latest block. The same config
 * plans the same Safe transaction until the Safe's selection changes.
 */
export async function planFromConfig(value: unknown, rpcFor: AuthorityClients) {
  const config = parseAuthorityConfig(value);
  const { rpc, source } = await sourceFor(config, rpcFor);
  const proposal = await planAuthorityProposal(source, {
    safe: config.safe, nonce: config.nonce, newGraph: config.newGraph, action: config.action,
  });
  return { config, rpc, source, proposal, safeTxHash: safeTxHashes(proposal.envelope).safeTxHash };
}

type QueueReader = Pick<SafeQueue, "confirmedOwners" | "exportSignatures">;

/**
 * The lowest-addressed EOA owners with a Safe Queue confirmation, up to the threshold of the record the guard
 * checks: the current graph's root, or for an activation the new graph's.
 */
export async function queueAuthoritySignatures(queue: QueueReader, proposal: AuthorityProposal): Promise<Hex> {
  const [{ record }] = proposal.currentGraph.nodes.length ? proposal.currentGraph.nodes : proposal.newGraph.nodes;
  const eoas = new Set(record.owners.filter(({ kind }) => kind === 0).map(({ owner }) => owner.toLowerCase()));
  const chosen = (await queue.confirmedOwners(proposal.envelope))
    .filter((owner) => eoas.has(owner.toLowerCase()))
    .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
    .slice(0, Number(record.threshold));
  if (BigInt(chosen.length) < record.threshold) {
    throw new Error(`Safe Queue holds ${chosen.length} of the ${record.threshold} EOA confirmations ${record.safe} needs; ` +
      "a nested Safe owner signs through a signatures file");
  }
  return queue.exportSignatures(proposal.envelope, chosen);
}

const liveFallback = (live: Hex | undefined, at: string) => async (): Promise<Hex> => {
  if (live === undefined) {
    throw new Error(`the live Safe rejects the portable signatures: add liveSignatures from its current owners to ${at}`);
  }
  return live;
};

/**
 * `crossecute authority prepare <config> (<signatures> | --queue) [--save <directory>]`: plans the config again,
 * refuses unless it is the transaction signed, and returns the checked and simulated staged execution. With
 * `save`, the submission is saved before the call returns. It sends nothing.
 */
export async function prepareFromConfig(
  value: unknown, from: { signatures: AuthoritySignatures; at: string } | { queue: QueueReader }, rpcFor: AuthorityClients,
  { save, log = console.error }: { save?: string; log?: (line: string) => void } = {},
): Promise<Call> {
  const { config, rpc, proposal, safeTxHash } = await planFromConfig(value, rpcFor);
  let portable: Hex, nestedApprovals: readonly NestedSafeApproval[] = [], collect = liveFallback(undefined, "a signatures file");
  if ("queue" in from) {
    portable = await queueAuthoritySignatures(from.queue, proposal);
  } else {
    const { signatures, at } = from;
    if (signatures.safeTxHash !== safeTxHash) {
      throw new Error(`${at} signs ${signatures.safeTxHash}, but the config now plans ${safeTxHash}: ` +
        "the Safe's selection or the config changed since signing");
    }
    ({ signatures: portable, nestedApprovals } = signatures);
    collect = liveFallback(signatures.liveSignatures, at);
  }
  const call = await prepareAuthorityExecution({
    rpc, proposal, multicall: config.multicall, portableSignatures: portable, nestedApprovals, collectLiveSignatures: collect,
    saveSubmission: save === undefined ? undefined : async (record) => {
      log(`Saved the submission to ${await saveAuthoritySubmission(save, record)}.`);
    },
  });
  if (save !== undefined && config.action.kind === "activate") log("An activation publishes no submission: nothing saved.");
  return call;
}

/**
 * `crossecute authority resend <config> <update-head> <directory> [<signatures>]`: prepares a saved submission's
 * source transaction again, with its saved portable signatures. The config supplies the chain, Safe, guard
 * history and Multicall3; its nonce, graph and action are not read. `live` supplies `liveSignatures`.
 */
export async function resendFromConfig(
  value: unknown, updateHead: string, directory: string, live: { signatures: AuthoritySignatures; at: string } | undefined,
  rpcFor: AuthorityClients,
): Promise<Call> {
  const config = parseAuthorityConfig(value);
  const { rpc, source } = await sourceFor(config, rpcFor);
  const head = word(updateHead, "update head");
  const saved = await loadAuthoritySubmission(directory, { chainId: source.chainId, guard: source.guard, updateHead: head });
  if (!isAddressEqual(saved.safe, config.safe)) throw new Error(`the saved submission is ${saved.safe}'s, not ${config.safe}'s`);
  if (live && live.signatures.safeTxHash !== head) throw new Error(`${live.at} signs ${live.signatures.safeTxHash}, not ${head}`);
  const { proposal, portableSignatures, nestedApprovals } = await rebuildAuthorityProposal(source, saved);
  return prepareAuthorityExecution({
    rpc, proposal, multicall: config.multicall, portableSignatures, nestedApprovals,
    collectLiveSignatures: liveFallback(live?.signatures.liveSignatures, live?.at ?? "a signatures file"),
  });
}

/** One line per fact a signer checks before acknowledging. */
export function describeAuthorityProposal({ envelope, newGraph }: AuthorityProposal, kind: AuthorityAction["kind"], blockNumber: bigint) {
  const { domainHash, messageHash, safeTxHash } = safeTxHashes(envelope);
  const [{ record }] = newGraph.nodes;
  return [
    `${kind} for Safe ${envelope.safe} on chain ${envelope.chainId} at nonce ${envelope.tx.nonce}, planned at block ${blockNumber}`,
    `New graph: ${newGraph.nodes.length} Safe(s); root threshold ${record.threshold} of ${record.owners.length} owner(s)`,
    `  domain hash:  ${domainHash}`,
    `  message hash: ${messageHash}`,
    `  safeTxHash:   ${safeTxHash}`,
  ];
}
