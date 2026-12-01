import { type Address, type PublicClient } from "viem";
import { EvidenceArchive } from "./archive.js";
import { ArchivedEvidenceSource, verifyEvidenceArchive } from "./archiveSource.js";
import { type SyncClient, syncEvidenceArchive } from "./archiveSync.js";
import { receiverAuthoritySelection, submitAuthorityBatchCalldata } from "./authority.js";
import { encodeEvm } from "./encoding.js";
import { address, object, text, uint, word } from "./json.js";
import { rpcEnvName } from "./scaffold.js";
import { type AuthorityGraph, encodeAuthorityGraph, relayLeafCalldata, submitLeafCalldata } from "./signed.js";
import { signedReceiverAbi } from "./signedAbi.js";

/** What `crossecute archive` reads to find an archive and its source chain. */
export type ArchiveConfig = {
  directory: string;
  chainId: bigint;
  guard: Address;
  guardFromBlock: bigint;
  /** The environment variable holding the source RPC URL. */
  rpcEnv: string;
  segmentBlocks?: bigint;
  logRange?: bigint;
};

export function parseArchiveConfig(value: unknown): ArchiveConfig {
  const c = object(value, ["directory", "chainId", "guard", "guardFromBlock", "rpcEnv"], "config", ["segmentBlocks", "logRange"]);
  const optional = (key: "segmentBlocks" | "logRange") => c[key] === undefined ? undefined : uint(c[key], key);
  return {
    directory: text(c.directory, "directory"),
    chainId: uint(c.chainId, "chainId"),
    guard: address(c.guard, "guard"),
    guardFromBlock: uint(c.guardFromBlock, "guardFromBlock"),
    rpcEnv: rpcEnvName(text(c.rpcEnv, "rpcEnv"), "rpcEnv"),
    segmentBlocks: optional("segmentBlocks"),
    logRange: optional("logRange"),
  };
}

export type ArchiveClients = (rpcEnv: string) => SyncClient & PublicClient;

/** `crossecute archive sync <config>`. */
export async function syncFromConfig(
  value: unknown, rpcFor: ArchiveClients, { log = console.log }: { log?: (line: string) => void } = {},
) {
  const { rpcEnv, guardFromBlock, ...config } = parseArchiveConfig(value);
  const result = await syncEvidenceArchive({ ...config, fromBlock: guardFromBlock, rpc: rpcFor(rpcEnv), log });
  log(result.cursor === undefined
    ? `Nothing to archive: finalized block ${result.finalized} is before block ${guardFromBlock}.`
    : `Archived through block ${result.cursor}; finalized block ${result.finalized}.`);
  return result;
}

/** `crossecute archive verify <config>`. Checks against the chain when the config's RPC variable is set. */
export async function verifyFromConfig(
  value: unknown, rpcFor: ArchiveClients | undefined, { log = console.log }: { log?: (line: string) => void } = {},
) {
  const config = parseArchiveConfig(value);
  const archive = await EvidenceArchive.open(config.directory, config);
  const rpc = rpcFor?.(config.rpcEnv);
  const report = await verifyEvidenceArchive(archive, rpc);
  for (const warning of report.warnings) log(`warning: ${warning}`);
  for (const safe of report.safes) log(`Safe ${safe.safe}: ${safe.updates} updates, head ${safe.updateHead}`);
  log(`Verified through block ${report.cursor}: ${report.safes.length} Safes, ${report.registrations} registrations ` +
    `of ${report.roots} roots, ${report.warnings.length} warnings.`);
  log(rpc
    ? "Selections and publication hashes match the chain at that block."
    : `Not checked against the chain: set ${config.rpcEnv} to check it.`);
  return report;
}

/** The archive behind the chain's finalized block. */
async function archivedSource(value: unknown, rpcFor: ArchiveClients) {
  const config = parseArchiveConfig(value);
  const archive = await EvidenceArchive.open(config.directory, config);
  const rpc = rpcFor(config.rpcEnv);
  const served = BigInt(await rpc.getChainId());
  if (served !== config.chainId) throw new Error(`the RPC serves chain ${served}, not ${config.chainId}`);
  const { number } = await rpc.getBlock({ blockTag: "finalized" });
  return new ArchivedEvidenceSource(archive, rpc, number, config.logRange);
}

/** `crossecute archive witness <config> <safe>`: the Safe's selected graph. */
export async function witnessFromConfig(value: unknown, safe: string, rpcFor: ArchiveClients) {
  const sourceSafe = address(safe, "safe");
  const source = await archivedSource(value, rpcFor);
  const selection = await source.selection(sourceSafe);
  const graph = await source.witness(sourceSafe, selection);
  if (!graph.nodes.length) throw new Error(`Safe ${sourceSafe} has no selected authority`);
  return {
    safe: sourceSafe, sourceBlock: source.blockNumber.toString(), updateHead: selection.updateHead,
    authorityHash: selection.authorityHash, graph: encodeAuthorityGraph(graph),
  };
}

/**
 * `crossecute archive catch-up <config> <safe> <from-head> [to-head]`: the successors of a receiver's head,
 * through the Safe's selected head unless `toHead` is given.
 */
export async function catchUpFromConfig(
  value: unknown, safe: string, fromHead: string, toHead: string | undefined, rpcFor: ArchiveClients,
) {
  const sourceSafe = address(safe, "safe");
  const from = word(fromHead, "from-head");
  const source = await archivedSource(value, rpcFor);
  const to = toHead === undefined ? (await source.selection(sourceSafe)).updateHead : word(toHead, "to-head");
  const updates = await source.successors(sourceSafe, from, to);
  return {
    safe: sourceSafe, sourceBlock: source.blockNumber.toString(), fromHead: from, toHead: to,
    updates: updates.map(({ updateHead, previousUpdateHash, bytes }) => ({ updateHead, previousUpdateHash, submission: bytes })),
    /** `submitAuthorityBatch` to the receiver; absent when there is nothing to submit. */
    submitCalldata: updates.length ? submitAuthorityBatchCalldata(updates) : undefined,
  };
}

/**
 * `crossecute archive leaf <config> <transmitter> <root> <leaf-hash> <receiver-rpc-env> <receiver>`: one
 * leaf's relay and direct submission calldata, under the graph the receiver selects.
 */
export async function leafFromConfig(
  value: unknown,
  { transmitter, root, leafHash, receiverRpcEnv, receiver }: Record<"transmitter" | "root" | "leafHash" | "receiverRpcEnv" | "receiver", string>,
  rpcFor: ArchiveClients,
) {
  const query = { transmitter: address(transmitter, "transmitter"), root: word(root, "root") };
  const wanted = word(leafHash, "leaf-hash");
  const at = { address: address(receiver, "receiver"), abi: signedReceiverAbi } as const;
  const destination = rpcFor(rpcEnvName(receiverRpcEnv, "receiver-rpc-env"));
  const [chainId, recognized, { authorityHash }] = await Promise.all([
    destination.getChainId(),
    destination.readContract({ ...at, functionName: "isSourceTransmitter", args: [query.transmitter] }),
    receiverAuthoritySelection(destination, at.address),
  ]);
  if (!recognized) throw new Error(`receiver ${at.address} does not accept transmitter ${query.transmitter}`);
  const authority = await destination.readContract({ ...at, functionName: "graph", args: [authorityHash] }) as AuthorityGraph;
  const source = await archivedSource(value, rpcFor);
  const delivery = await source.deliverableLeaf({ ...query, leafHash: wanted, authority });
  const { evidence, leaf, proof } = delivery;
  if (leaf.destination.toLowerCase() !== encodeEvm(BigInt(chainId), at.address).toLowerCase()) {
    throw new Error(`leaf ${wanted} is not addressed to receiver ${at.address} on chain ${chainId}`);
  }
  return {
    ...query, leafHash: wanted, receiver: at.address, destinationChainId: String(chainId),
    sourceBlock: source.blockNumber.toString(), nonce: leaf.nonce.toString(),
    /** To the source transmitter, with the quoted fee. */
    relayCalldata: relayLeafCalldata(evidence, leaf, proof),
    /** To the receiver. */
    submitCalldata: submitLeafCalldata(evidence, leaf, proof),
  };
}
