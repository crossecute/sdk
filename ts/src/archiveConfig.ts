import { type Address, type PublicClient, isAddressEqual } from "viem";
import { EvidenceArchive } from "./archive.js";
import { ArchivedEvidenceSource, OfflineEvidenceSource, verifyEvidenceArchive } from "./archiveSource.js";
import { type SyncClient, finalizedBlock, syncEvidenceArchive } from "./archiveSync.js";
import { receiverAuthoritySelection, submitAuthorityBatchCalldata } from "./authorityRelay.js";
import { encodeEvm } from "./encoding.js";
import { address, object, text, uint, word } from "./json.js";
import { rpcEnvName } from "./scaffoldInput.js";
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

export type ArchiveStatus = {
  chainId: string;
  guard: Address;
  /** The config's `guardFromBlock`. */
  firstBlock: string;
  /** The last archived block; absent while the archive holds none. */
  cursor?: string;
  segments: number;
  /** Present only when the config's RPC variable is set. */
  finalizedBlock?: string;
  /** Finalized blocks the archive does not hold yet; the whole range from `firstBlock` while it is empty. */
  lag?: string;
};

/**
 * `crossecute archive status <config> [--max-lag <blocks>]`. Reads the archive, checking every file as `verify`
 * does, and the chain's finalized block when `rpcFor` is given; writes nothing. Throws when the lag exceeds
 * `maxLag`, and when `maxLag` is given without an RPC to measure it.
 */
export async function statusFromConfig(
  value: unknown, rpcFor: ArchiveClients | undefined, { maxLag }: { maxLag?: bigint } = {},
): Promise<ArchiveStatus> {
  const config = parseArchiveConfig(value);
  if (maxLag !== undefined && !rpcFor) throw new Error(`--max-lag needs ${config.rpcEnv} to be set`);
  const archive = await EvidenceArchive.open(config.directory, config);
  const { cursor, nextBlock, segments, scope } = archive;
  const status: ArchiveStatus = {
    chainId: scope.chainId.toString(), guard: scope.guard, firstBlock: scope.fromBlock.toString(),
    ...(cursor === undefined ? {} : { cursor: cursor.toString() }), segments: segments.length,
  };
  if (!rpcFor) return status;
  const finalized = await finalizedBlock(rpcFor(config.rpcEnv), config.chainId);
  const lag = finalized >= nextBlock ? finalized - nextBlock + 1n : 0n;
  if (maxLag !== undefined && lag > maxLag) {
    throw new Error(`the archive is ${lag} blocks behind finalized block ${finalized}, more than --max-lag ${maxLag}: ` +
      (cursor === undefined ? "it holds no blocks" : `it ends at block ${cursor}`));
  }
  return { ...status, finalizedBlock: finalized.toString(), lag: lag.toString() };
}

/** The archive behind the chain's finalized block. */
async function archivedSource(value: unknown, rpcFor: ArchiveClients) {
  const config = parseArchiveConfig(value);
  const archive = await EvidenceArchive.open(config.directory, config);
  const rpc = rpcFor(config.rpcEnv);
  const number = await finalizedBlock(rpc, config.chainId);
  return new ArchivedEvidenceSource(archive, rpc, number, config.logRange);
}

/** What an offline result says about itself. */
const OFFLINE_NOTE = "Checked against the archive only, as of archiveCursor: a newer update may exist, the newest " +
  "segment may be incomplete and the archived logs are not confirmed by the chain. A receiver verifies signatures on delivery.";

/** The source of a retrieval: the archive behind the chain's finalized block, or the archive alone. */
async function retrievalSource(value: unknown, rpcFor: ArchiveClients, offline: boolean) {
  if (!offline) {
    const source = await archivedSource(value, rpcFor);
    return { source, checked: { sourceBlock: source.blockNumber.toString() } };
  }
  const config = parseArchiveConfig(value);
  const source = new OfflineEvidenceSource(await EvidenceArchive.open(config.directory, config));
  return { source, checked: { archiveCursor: source.blockNumber.toString(), checked: "archive only", note: OFFLINE_NOTE } };
}

export type RetrievalOptions = {
  /** Read the archive alone, without the source chain. */
  offline?: boolean;
};

/** `crossecute archive witness <config> <safe>`: the Safe's selected graph. */
export async function witnessFromConfig(
  value: unknown, safe: string, rpcFor: ArchiveClients, { offline = false }: RetrievalOptions = {},
) {
  const sourceSafe = address(safe, "safe");
  const { source, checked } = await retrievalSource(value, rpcFor, offline);
  const selection = await source.selection(sourceSafe);
  const graph = await source.witness(sourceSafe, selection);
  if (!graph.nodes.length) throw new Error(`Safe ${sourceSafe} has no selected authority`);
  return {
    safe: sourceSafe, ...checked, updateHead: selection.updateHead,
    authorityHash: selection.authorityHash, graph: encodeAuthorityGraph(graph),
  };
}

/**
 * `crossecute archive catch-up <config> <safe> <from-head> [to-head]`: the successors of a receiver's head,
 * through the Safe's selected head unless `toHead` is given.
 */
export async function catchUpFromConfig(
  value: unknown, safe: string, fromHead: string, toHead: string | undefined, rpcFor: ArchiveClients,
  { offline = false }: RetrievalOptions = {},
) {
  const sourceSafe = address(safe, "safe");
  const from = word(fromHead, "from-head");
  const { source, checked } = await retrievalSource(value, rpcFor, offline);
  const to = toHead === undefined ? (await source.selection(sourceSafe)).updateHead : word(toHead, "to-head");
  const updates = await source.successors(sourceSafe, from, to);
  return {
    safe: sourceSafe, ...checked, fromHead: from, toHead: to,
    updates: updates.map(({ updateHead, previousUpdateHash, bytes }) => ({ updateHead, previousUpdateHash, submission: bytes })),
    /** `submitAuthorityBatch` to the receiver; absent when there is nothing to submit. */
    submitCalldata: updates.length ? submitAuthorityBatchCalldata(updates) : undefined,
  };
}

/**
 * `crossecute archive leaf <config> <transmitter> <root> <leaf-hash> <receiver-rpc-env> <receiver>`: one
 * leaf's relay and direct submission calldata, under the graph the receiver selects. Offline, only the
 * receiver is read: the registration is checked against that graph alone, and only the direct submission
 * is returned, since a relay needs the source chain.
 */
export async function leafFromConfig(
  value: unknown,
  { transmitter, root, leafHash, receiverRpcEnv, receiver }: Record<"transmitter" | "root" | "leafHash" | "receiverRpcEnv" | "receiver", string>,
  rpcFor: ArchiveClients,
  { offline = false }: RetrievalOptions = {},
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
  const { source, checked } = await retrievalSource(value, rpcFor, offline);
  if (offline) {
    // The archive's guard is the only link to the receiver's source, and a wrong archive finds nothing.
    const guard = await destination.readContract({ ...at, functionName: "SOURCE_AUTHORITY_GUARD" });
    if (!isAddressEqual(guard, source.archive.scope.guard)) {
      throw new Error(`receiver ${at.address} follows guard ${guard}, not the archive's ${source.archive.scope.guard}`);
    }
  }
  const delivery = await source.deliverableLeaf({ ...query, leafHash: wanted, authority });
  const { evidence, leaf, proof } = delivery;
  if (leaf.destination.toLowerCase() !== encodeEvm(BigInt(chainId), at.address).toLowerCase()) {
    throw new Error(`leaf ${wanted} is not addressed to receiver ${at.address} on chain ${chainId}`);
  }
  return {
    ...query, leafHash: wanted, receiver: at.address, destinationChainId: String(chainId),
    ...checked, nonce: leaf.nonce.toString(),
    /** To the source transmitter, with the quoted fee. Not offered offline. */
    ...(offline ? {} : { relayCalldata: relayLeafCalldata(evidence, leaf, proof) }),
    /** To the receiver. */
    submitCalldata: submitLeafCalldata(evidence, leaf, proof),
  };
}
