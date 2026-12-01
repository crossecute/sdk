import {
  type Address, type Hex, type PublicClient, createPublicClient, custom, decodeFunctionResult, getAddress, keccak256,
  parseEventLogs, toEventSelector, toHex, zeroHash,
} from "viem";
import { type EvidenceArchive } from "./archive.js";
import { type ApprovalLookup, EvidenceSource, type RegistrationQuery, requireRegistrationEvidence } from "./evidence.js";
import { InvalidSignedEvidence } from "./quorum.js";
import { type AuthorityGraph, type SignedSafeTx, authorityGraphHash } from "./signed.js";
import { crossecuteGuardAbi, sourceAuthorityGuardAbi } from "./signedAbi.js";

type SourceRpc = Pick<PublicClient, "readContract" | "getLogs">;

const eventOf = <const Abi extends readonly { type: string; name?: string }[], Name extends string>(abi: Abi, name: Name) =>
  abi.find((entry) => entry.type === "event" && entry.name === name) as Extract<Abi[number], { type: "event"; name: Name }>;
const events = [
  eventOf(sourceAuthorityGuardAbi, "AuthorityActivated"),
  eventOf(sourceAuthorityGuardAbi, "AuthorityPublished"),
  eventOf(sourceAuthorityGuardAbi, "AuthorityUpdateExecuted"),
  eventOf(crossecuteGuardAbi, "RootRegistrationPublished"),
] as const;
const leafTopic = toEventSelector(eventOf(crossecuteGuardAbi, "LeafPublished"));

/** The archive's logs, answering `getLogs` as a node holding exactly them would. */
function archivedLogs(archive: EvidenceArchive): Pick<PublicClient, "getLogs"> {
  const { guard } = archive.scope;
  return createPublicClient({
    transport: custom({
      async request({ method, params }: { method: string; params: any[] }) {
        if (method !== "eth_getLogs") throw new Error(`the archive cannot answer ${method}`);
        const [{ address, topics = [], fromBlock, toBlock }] = params;
        if (address.toLowerCase() !== guard.toLowerCase()) throw new Error(`the archive holds no logs of ${address}`);
        const wanted = (topics as (Hex | Hex[] | null)[]).map((t) => t === null ? null : [t].flat().map((x) => x.toLowerCase()));
        return archive.logs(BigInt(fromBlock), BigInt(toBlock))
          .filter((l) => wanted.every((t, i) => t === null || t.includes(l.topics[i])))
          .map((l) => ({
            address: guard, topics: l.topics, data: l.data, blockNumber: toHex(l.blockNumber), blockHash: l.blockHash,
            logIndex: toHex(l.logIndex), transactionHash: l.transactionHash, transactionIndex: "0x0", removed: false,
          }));
      },
    }, { retryCount: 0 }),
  });
}

/** Logs through the archive's cursor come from the archive, later ones and every contract read from `rpc`. */
function archivedRpc(archive: EvidenceArchive, rpc: SourceRpc): SourceRpc {
  const stored = archivedLogs(archive);
  const getLogs = async (query: { fromBlock: bigint; toBlock: bigint }) => {
    const { cursor } = archive;
    const { fromBlock, toBlock } = query;
    if (cursor === undefined || fromBlock > cursor) return rpc.getLogs(query as never);
    const covered = await stored.getLogs({ ...query, toBlock: toBlock < cursor ? toBlock : cursor } as never);
    if (toBlock <= cursor) return covered;
    return [...covered, ...await rpc.getLogs({ ...query, fromBlock: cursor + 1n } as never)];
  };
  return { readContract: rpc.readContract, getLogs: getLogs as SourceRpc["getLogs"] };
}

/**
 * An `EvidenceSource` that reads archived logs, so the source RPC does not have to serve history. Every
 * result passes the same checks, against contract reads from `rpc` at `blockNumber`. For each nested
 * approval of a registration it uses the copy archived at the record's block, or the guard's where none is
 * archived; a record that fails with those is checked again with only the guard's.
 */
export class ArchivedEvidenceSource extends EvidenceSource {
  /** `logRange` bounds each request `rpc` receives for blocks after the archive's cursor. */
  constructor(readonly archive: EvidenceArchive, rpc: SourceRpc, blockNumber: bigint, logRange?: bigint) {
    const { chainId, guard, fromBlock } = archive.scope;
    super(archivedRpc(archive, rpc), chainId, guard, blockNumber, fromBlock, logRange);
  }

  protected override approvalLookups(recordBlock: bigint): readonly ApprovalLookup[] {
    const live = super.approvalLookups(recordBlock);
    const archived: ApprovalLookup = async (childSafe, messageHash) =>
      archivedApproval(this.archive, childSafe, messageHash, recordBlock) ?? this.approval(childSafe, messageHash);
    return [archived, ...live];
  }
}

function archivedApproval(archive: EvidenceArchive, childSafe: Address, messageHash: Hex, atOrBefore: bigint) {
  const stored = archive.approval(childSafe, messageHash, atOrBefore);
  return stored && decodeFunctionResult({
    abi: crossecuteGuardAbi, functionName: "getApproval", data: stored.result,
  }) as SignedSafeTx;
}

type GuardEvents = ReturnType<typeof guardEvents>;

/** The archive's events the readers use, in chain order. */
function guardEvents(archive: EvidenceArchive) {
  const { cursor, scope: { fromBlock } } = archive;
  return cursor === undefined ? [] : parseEventLogs({ abi: events, logs: archive.logs(fromBlock, cursor) as never, strict: true });
}

/** `getLogs` and the contract reads the evidence readers make of the guard, answered from the archive alone. */
function archiveReads(archive: EvidenceArchive, logs: GuardEvents): SourceRpc {
  const { cursor, scope: { fromBlock } } = archive;
  const submissions = new Map<string, Hex>();
  const selections = new Map<string, { updateHead: Hex; authorityHash: Hex }>();
  for (const log of logs) {
    if (log.eventName === "AuthorityPublished") {
      submissions.set(`${log.args.sourceSafe}:${log.args.updateHead}`, keccak256(log.args.submission));
    } else if (log.eventName === "AuthorityUpdateExecuted") {
      const { sourceSafe, updateHead, authorityHash } = log.args;
      selections.set(sourceSafe, { updateHead, authorityHash });
    }
  }
  const roots = new Set(archive.logs(fromBlock, cursor ?? fromBlock).filter((l) => l.topics[0] === leafTopic).map((l) => l.topics[1]));
  return {
    getLogs: archivedLogs(archive).getLogs,
    readContract: async ({ functionName, args }: { functionName: string; args: readonly Hex[] }) => {
      if (functionName === "publishedAuthority") return submissions.get(`${getAddress(args[0])}:${args[1]}`) ?? zeroHash;
      if (functionName === "isPublished") return roots.has(args[0].toLowerCase() as Hex);
      if (functionName === "selection") return selections.get(getAddress(args[0])) ?? { updateHead: zeroHash, authorityHash: zeroHash };
      throw new Error(`the archive cannot answer ${functionName}`);
    },
  } as unknown as SourceRpc;
}

/**
 * An `ArchivedEvidenceSource` that needs no RPC. The guard's `selection` and `publishedAuthority` come from
 * the archive's own logs, as of its cursor, so results are checked against the archive and not the chain:
 * they cannot show that a newer update exists or that the newest segment is complete, and the archived
 * logs themselves are unconfirmed. Registrations take the Safe from the authority graph supplied, which
 * must be the registering Safe's, and use archived approvals only. A receiver verifies the signatures of
 * whatever is delivered to it.
 */
export class OfflineEvidenceSource extends ArchivedEvidenceSource {
  constructor(archive: EvidenceArchive, logs: GuardEvents = guardEvents(archive)) {
    const { cursor, scope: { fromBlock } } = archive;
    if (cursor === undefined) throw new Error("the archive holds no blocks");
    super(archive, archiveReads(archive, logs), cursor, cursor - fromBlock + 1n);
  }

  protected override async registrationOwner({ authority }: RegistrationQuery): Promise<Address> {
    if (!authority.nodes.length) throw new Error("the authority graph is empty");
    return authority.nodes[0].record.safe;
  }

  protected override approvalLookups(recordBlock: bigint): readonly ApprovalLookup[] {
    return [async (childSafe, messageHash) => {
      const approval = archivedApproval(this.archive, childSafe, messageHash, recordBlock);
      if (!approval) throw new InvalidSignedEvidence(`no archived approval of ${messageHash} by ${childSafe}`);
      return approval;
    }];
  }
}

export type VerifiedSafe = { safe: Address; activationHead: Hex; updateHead: Hex; authorityHash: Hex; updates: number };
export type ArchiveReport = {
  cursor: bigint;
  safes: readonly VerifiedSafe[];
  /** Distinct registered roots whose leaves the archive rebuilds. */
  roots: number;
  registrations: number;
  /** Registrations that may be undeliverable. These do not fail verification. */
  warnings: readonly string[];
};

/**
 * Checks that the archive can recover what it names: every Safe's updates link back to its activation
 * graph, and every registered root has its leaves. With `rpc`, also checks the last block's hash, each
 * Safe's selection there and each publication hash against the chain. Without it, the archive is only
 * checked against itself. Neither finds a Safe or a registration whose every log is absent.
 */
export async function verifyEvidenceArchive(
  archive: EvidenceArchive, rpc?: Pick<PublicClient, "readContract" | "getBlock" | "getChainId">,
): Promise<ArchiveReport> {
  const { cursor, scope: { chainId, guard, fromBlock } } = archive;
  if (cursor === undefined) throw new Error("the archive holds no blocks");
  const logs = guardEvents(archive);
  const of = <Name extends (typeof logs)[number]["eventName"]>(name: Name) =>
    logs.filter((l): l is Extract<(typeof logs)[number], { eventName: Name }> => l.eventName === name);
  const activated = of("AuthorityActivated"), published = of("AuthorityPublished");
  const executed = of("AuthorityUpdateExecuted"), registered = of("RootRegistrationPublished");

  const submissions = new Set(published.map(({ args }) => `${args.sourceSafe}:${args.updateHead}`));
  const roots = new Set(archive.logs(fromBlock, cursor).filter((l) => l.topics[0] === leafTopic).map((l) => l.topics[1]));
  const source = new OfflineEvidenceSource(archive, logs);

  const safes: VerifiedSafe[] = [];
  const graphs = new Map<Address, AuthorityGraph>();
  for (const safe of new Set([...activated, ...published, ...executed].map(({ args }) => args.sourceSafe))) {
    const history = executed.filter((l) => l.args.sourceSafe === safe).map((l) => l.args);
    const activations = activated.filter((l) => l.args.sourceSafe === safe);
    if (activations.length !== 1) throw new Error(`Safe ${safe} has ${activations.length} archived activations, not one`);
    const activationHead = activations[0].args.updateHead;
    if (history[0]?.updateHead !== activationHead) throw new Error(`Safe ${safe} has no archived execution of its activation`);
    const latest = history.at(-1)!;
    for (const { updateHead } of history.slice(1)) {
      if (!submissions.has(`${safe}:${updateHead}`)) throw new Error(`Safe ${safe} is missing the publication of ${updateHead}`);
    }
    const unexecuted = published.find((l) => l.args.sourceSafe === safe &&
      !history.slice(1).some(({ updateHead }) => updateHead === l.args.updateHead));
    if (unexecuted) throw new Error(`Safe ${safe} is missing the execution of ${unexecuted.args.updateHead}`);
    const { graph } = await source.activation(safe, activationHead);
    const updates = await source.successors(safe, activationHead, latest.updateHead);
    if (updates.length !== history.length - 1 || updates.some((u, i) =>
      u.updateHead !== history[i + 1].updateHead || authorityGraphHash(chainId, u.newGraph) !== history[i + 1].authorityHash)) {
      throw new Error(`Safe ${safe} has executed updates that do not link back to its activation`);
    }
    graphs.set(safe, updates.at(-1)?.newGraph ?? graph);
    safes.push({
      safe, activationHead, updateHead: latest.updateHead, authorityHash: latest.authorityHash, updates: updates.length,
    });
  }

  const registeredRoots = new Set(registered.map(({ args }) => args.root));
  for (const root of registeredRoots) {
    if (!roots.has(root)) throw new Error(`the archive holds no leaves of registered root ${root}`);
    await source.publication(root);
  }

  const warnings: string[] = [];
  const records = new Map<string, (typeof registered)[number][]>();
  for (const record of registered) {
    const key = `${record.args.safe}:${record.args.root}`;
    records.set(key, [...(records.get(key) ?? []), record]);
  }
  for (const group of records.values()) {
    const { safe, root } = group[0].args;
    const authority = graphs.get(safe);
    if (!authority) {
      warnings.push(`root ${root}: registering Safe ${safe} has no archived activation`);
      continue;
    }
    const reasons: string[] = [];
    for (const { args: { signedSafeTx }, blockNumber } of group) {
      const record = signedSafeTx as SignedSafeTx;
      try {
        await requireRegistrationEvidence({
          chainId, safe, root, authority, signedSafeTx: record, transmitter: record.safeTx.to,
          async approvalOf(childSafe, messageHash) {
            const approval = archivedApproval(archive, childSafe, messageHash, blockNumber!);
            if (!approval) throw new InvalidSignedEvidence(`no archived approval of ${messageHash} by ${childSafe}`);
            return approval;
          },
        });
        break;
      } catch (error) {
        if (!(error instanceof InvalidSignedEvidence)) throw error;
        reasons.push(error.message);
      }
    }
    if (reasons.length === group.length) {
      warnings.push(`root ${root}: no registration by ${safe} passes its latest source graph: ${[...new Set(reasons)].join(", ")}`);
    }
  }

  if (rpc) await requireChainAgrees(archive, rpc, safes, published);
  return { cursor, safes, roots: registeredRoots.size, registrations: registered.length, warnings };
}

async function requireChainAgrees(
  archive: EvidenceArchive, rpc: Pick<PublicClient, "readContract" | "getBlock" | "getChainId">,
  safes: readonly VerifiedSafe[], published: readonly { args: { sourceSafe: Address; updateHead: Hex; submission: Hex } }[],
): Promise<void> {
  const { chainId, guard } = archive.scope;
  const { toBlock: blockNumber, toBlockHash } = archive.segments.at(-1)!;
  if (BigInt(await rpc.getChainId()) !== chainId) throw new Error(`the RPC does not serve chain ${chainId}`);
  const { hash } = await rpc.getBlock({ blockNumber });
  if (hash !== toBlockHash) throw new Error(`block ${blockNumber} is ${hash} on this RPC and ${toBlockHash} in the archive`);
  const at = { address: guard, abi: sourceAuthorityGuardAbi, blockNumber } as const;
  for (const { safe, updateHead, authorityHash } of safes) {
    const selected = await rpc.readContract({ ...at, functionName: "selection", args: [safe] });
    if (selected.updateHead !== updateHead || selected.authorityHash !== authorityHash) {
      throw new Error(`Safe ${safe} selects ${selected.updateHead} on chain at block ${blockNumber}, and the archive ends at ${updateHead}`);
    }
  }
  for (const { args: { sourceSafe, updateHead, submission } } of published) {
    const expected = await rpc.readContract({ ...at, functionName: "publishedAuthority", args: [sourceSafe, updateHead] });
    if (expected !== keccak256(submission)) {
      throw new Error(`the archived publication of ${updateHead} by ${sourceSafe} differs from the guard's`);
    }
  }
}
