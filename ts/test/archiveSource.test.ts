import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Address, type Hex, concatHex, decodeFunctionResult, encodeAbiParameters, encodeEventTopics,
  encodeFunctionData, getAddress, keccak256, size, sliceHex, toHex, zeroAddress, zeroHash,
} from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ArchivedEvidenceSource, type AuthorityGraph, EvidenceArchive, EvidenceSource, OfflineEvidenceSource, authorityGraphHash,
  catchUpFromConfig, crossecuteGuardAbi, decodeAuthorityGraph, decodeAuthoritySubmission, encodeAuthorityGraph,
  encodeEvm, leafFromConfig, relayLeafCalldata, signedReceiverAbi, signedSafeTxHash, sourceAuthorityGuardAbi, submitLeafCalldata,
  syncEvidenceArchive, verifyEvidenceArchive, verifyFromConfig, witnessFromConfig,
} from "../src/index.js";
import {
  type Log, type RecordedCall, type Tamper, chainId, child, flipByte, guard, lone, receiverGraph, recordedClient,
  replace, safe, topics, transmitter, v, vector, without,
} from "./evidenceVector.js";

const END = 20n;
let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "crossecute-retrieval-")); });
afterEach(() => rm(directory, { recursive: true, force: true }));

const chain = (tamper: Tamper = {}) => recordedClient(tamper, END, true);
/** A source RPC that serves state but no log history. */
const pruned = (tamper: Tamper = {}) => chain({
  ...tamper, request: (method) => { if (method === "eth_getLogs") throw new Error("history is pruned"); },
});
let archives = 0;
async function synced(tamper: Tamper = {}, finalized = END, at = join(directory, String(archives++))) {
  await syncEvidenceArchive({
    rpc: recordedClient(tamper, finalized, true), directory: at, chainId, guard, fromBlock: 0n, segmentBlocks: 3n,
  });
  return EvidenceArchive.open(at, { chainId, guard });
}
const logsOf = (topic: Hex, owner?: Address) => vector.logs.filter((l) =>
  l.topics[0] === topic && (!owner || BigInt(l.topics[1]) === BigInt(owner)));
const approvalSelector = sliceHex(encodeFunctionData({
  abi: crossecuteGuardAbi, functionName: "getApproval", args: [child, zeroHash],
}), 0, 4);
const reverted = vector.calls.find((c) => !c.ok)!.result;
const noLiveApproval = (c: RecordedCall) => c.data.startsWith(approvalSelector) ? { ...c, ok: false, result: reverted } : c;
const query = { transmitter, root: v.root, authority: receiverGraph };
const source = (archive: EvidenceArchive, rpc = pruned()) => new ArchivedEvidenceSource(archive, rpc, END);

describe("archive verification", () => {
  it("accepts the whole recorded history, alone and against the chain", async () => {
    const archive = await synced();
    const offline = await verifyEvidenceArchive(archive);
    expect(await verifyEvidenceArchive(archive, chain())).toEqual(offline);
    expect(offline).toMatchObject({ cursor: END, roots: 2, registrations: logsOf(topics.registration).length });
    const parent = offline.safes.find((s) => s.safe === safe)!;
    expect(parent).toMatchObject({ activationHead: v.activationHead, updateHead: v.successor1Head, updates: 2 });
    expect(offline.safes.map((s) => s.safe)).toEqual(expect.arrayContaining([safe, child, lone]));
    // The registration signed with `v = 1` is the only one no receiver could accept.
    expect(offline.warnings).toHaveLength(1);
    expect(offline.warnings[0]).toContain(v.approvedRoot);
    expect(offline.warnings[0]).toContain("v = 1");
  });

  it("fails when any activation, update or leaf log is missing", async () => {
    const [, middle] = logsOf(topics.executed, safe);
    const cases: [Log, string][] = [
      ...logsOf(topics.activated).map((l): [Log, string] => [l, "archived activations"]),
      ...logsOf(topics.published, safe).map((l): [Log, string] => [l, "missing the publication"]),
      [middle, "missing the execution"],
      [logsOf(topics.executed, safe)[0], "no archived execution of its activation"],
      ...vector.logs.filter((l) => l.topics[0] === topics.leaf && l.topics[1] === v.approvedRoot)
        .map((l): [Log, string] => [l, "holds no leaves"]),
      [vector.logs.find((l) => l.topics[0] === topics.leaf && l.topics[1] === v.root)!, "missing leaves"],
    ];
    expect(cases.length).toBeGreaterThan(6);
    for (const [log, message] of cases) {
      await expect(verifyEvidenceArchive(await synced({ logs: without(log) }))).rejects.toThrow(message);
    }
  });

  it("needs the chain to notice a missing newest update or an altered publication", async () => {
    const newest = logsOf(topics.published, safe).at(-1)!;
    const lastExecution = logsOf(topics.executed, safe).at(-1)!;
    const short = await synced({ logs: (all) => without(newest)(without(lastExecution)(all)) });
    await expect(verifyEvidenceArchive(short)).resolves.toBeDefined();
    await expect(verifyEvidenceArchive(short, chain())).rejects.toThrow("selects");

    // A signature byte, which neither the Safe transaction hash nor the graph covers.
    const { signatures } = decodeAuthoritySubmission(v.successor1).evidence.signedSafeTx;
    // Inside the last EOA entry's `s`, past every offset and length word.
    const at = newest.data.indexOf(signatures.slice(-100, -2));
    expect(at).toBeGreaterThan(0);
    const altered = await synced({ logs: replace(newest, { data: flipByte(newest.data, (at - 2) / 2) }) });
    await expect(verifyEvidenceArchive(altered, chain())).rejects.toThrow("differs from the guard's");
  });

  it("rejects an activation graph its execution does not name", async () => {
    const log = logsOf(topics.activated, safe)[0];
    const graph = decodeAuthorityGraph(v.activationGraph);
    const changed = { nodes: graph.nodes.map((n, i) => i ? { ...n, record: { ...n.record, threshold: 1n } } : n) };
    const data = encodeAbiParameters([{ type: "bytes" }], [encodeAuthorityGraph(changed)]);
    await expect(verifyEvidenceArchive(await synced({ logs: replace(log, { data }) })))
      .rejects.toThrow("witness hash mismatch");
  });

  it("rejects an empty archive, another chain and another history", async () => {
    const empty = await EvidenceArchive.create(join(directory, "empty"), { chainId, guard, fromBlock: 0n });
    await expect(verifyEvidenceArchive(empty)).rejects.toThrow("holds no blocks");
    const archive = await synced();
    await expect(verifyEvidenceArchive(archive, chain({ chainId: 1n }))).rejects.toThrow("does not serve chain 10");
    await expect(verifyEvidenceArchive(archive, chain({ blockHash: () => zeroHash }))).rejects.toThrow("in the archive");
  });
});

describe("retrieval through the archive", () => {
  it("recovers witnesses, catch-up and delivery calldata from a restored copy, without source logs", async () => {
    const original = await synced();
    const copy = join(directory, "restored");
    await cp(join(original.path, "..", ".."), copy, { recursive: true });
    await rm(join(original.path, "..", ".."), { recursive: true });
    const history = source(await EvidenceArchive.open(copy, { chainId, guard }));

    await expect(history.witness(lone, await history.selection(lone))).resolves.toEqual(decodeAuthorityGraph(v.loneGraph));
    expect(encodeAuthorityGraph((await history.activation(safe, v.activationHead)).graph)).toBe(v.activationGraph);
    const updates = await history.successors(safe, v.activationHead, v.successor1Head);
    expect(updates.map(({ bytes }) => bytes)).toEqual([v.successor0, v.successor1]);
    const direct = await history.deliverableLeaf({ ...query, leafHash: v.firstLeafHash });
    expect(submitLeafCalldata(direct.evidence, direct.leaf, direct.proof)).toBe(v.submitCalldata);
    const relayed = await history.deliverableLeaf({ ...query, leafHash: v.secondLeafHash });
    expect(relayLeafCalldata(relayed.evidence, relayed.leaf, relayed.proof)).toBe(v.relayCalldata);
  });

  it("returns an empty catch-up at the target and never walks backwards", async () => {
    const history = source(await synced());
    await expect(history.successors(safe, v.successor1Head, v.successor1Head)).resolves.toEqual([]);
    await expect(history.successors(safe, v.successor1Head, v.activationHead)).rejects.toThrow("is not an ancestor");
  });

  it("takes blocks after the cursor from the source RPC", async () => {
    const partial = await synced({}, 3n);
    expect(partial.cursor).toBe(3n);
    const asked: bigint[] = [];
    const live = chain({
      request(method, params) { if (method === "eth_getLogs") asked.push(BigInt(params[0].fromBlock)); },
    });
    const history = source(partial, live);
    await expect(history.deliverableLeaf({ ...query, leafHash: v.firstLeafHash })).resolves.toBeDefined();
    await expect(history.successors(safe, v.activationHead, v.successor1Head)).resolves.toHaveLength(2);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((from) => from > 3n)).toBe(true);
    await expect(source(partial).publication(v.root)).rejects.toThrow("history is pruned");
  });

  it("uses the approval archived at registration after the guard's is gone", async () => {
    const archive = await synced();
    const gone = pruned({ call: noLiveApproval });
    const history = source(archive, gone);
    const direct = await history.deliverableLeaf({ ...query, leafHash: v.firstLeafHash });
    expect(submitLeafCalldata(direct.evidence, direct.leaf, direct.proof)).toBe(v.submitCalldata);
    const logsOnly = new EvidenceSource(
      { readContract: gone.readContract, getLogs: chain().getLogs }, chainId, guard, END, 0n);
    await expect(logsOnly.registration(query)).rejects.toThrow("the guard has no approval");
  });

  it("falls back to the guard's approval when the archived one does not satisfy the graph", async () => {
    // Archived with an approval of another transaction.
    const other = (c: RecordedCall): RecordedCall => {
      if (!c.data.startsWith(approvalSelector) || !c.ok) return c;
      const call = { abi: crossecuteGuardAbi, functionName: "getApproval" } as const;
      const real = decodeFunctionResult({ ...call, data: c.result });
      const changed = { ...real, safeTx: { ...real.safeTx, operation: 0 } };
      return { ...c, result: encodeAbiParameters(call.abi.find((e) => e.type === "function" && e.name === "getApproval")!.outputs as never, [changed] as never) };
    };
    const archive = await synced({ call: other });
    expect(archive.segments.flatMap((s) => s.approvals).length).toBeGreaterThan(0);
    await expect(source(archive).registration(query)).resolves.toBeDefined();
    await expect(source(archive, pruned({ call: noLiveApproval })).registration(query))
      .rejects.toThrow("does not approve");
  });

  it("reads the guard's approval when the archive holds none", async () => {
    const archive = await synced({ call: noLiveApproval });
    await expect(source(archive).registration(query)).resolves.toBeDefined();
  });

  it("reports missing evidence instead of a partial result", async () => {
    const [first] = logsOf(topics.published, safe);
    const history = source(await synced({ logs: without(first) }), chain());
    await expect(history.successors(safe, v.activationHead, v.successor1Head)).rejects.toThrow("missing AuthorityPublished");
  });

  it("checks archived logs against the chain", async () => {
    const [first] = logsOf(topics.published, safe);
    const archive = await synced({ logs: replace(first, { data: flipByte(first.data, size(first.data) - 200) }) });
    await expect(source(archive).successors(safe, v.activationHead, v.successor1Head))
      .rejects.toThrow("publication hash mismatch");
  });
});

describe("retrieval from the archive alone", () => {
  const offline = (archive: EvidenceArchive) => new OfflineEvidenceSource(archive);
  const restored = async () => {
    const original = await synced();
    const copy = join(directory, "restored");
    await cp(join(original.path, "..", ".."), copy, { recursive: true });
    await rm(join(original.path, "..", ".."), { recursive: true });
    return offline(await EvidenceArchive.open(copy, { chainId, guard }));
  };

  it("recovers selections, witnesses, catch-up and delivery calldata from a restored copy", async () => {
    const history = await restored();
    await expect(history.selection(safe)).resolves.toEqual({
      updateHead: v.successor1Head, authorityHash: authorityGraphHash(chainId, receiverGraph),
    });
    await expect(history.witness(safe, await history.selection(safe))).resolves.toEqual(receiverGraph);
    await expect(history.witness(lone, await history.selection(lone))).resolves.toEqual(decodeAuthorityGraph(v.loneGraph));
    expect(encodeAuthorityGraph((await history.activation(safe, v.activationHead)).graph)).toBe(v.activationGraph);
    const updates = await history.successors(safe, v.activationHead, v.successor1Head);
    expect(updates.map(({ bytes }) => bytes)).toEqual([v.successor0, v.successor1]);
    const direct = await history.deliverableLeaf({ ...query, leafHash: v.firstLeafHash });
    expect(submitLeafCalldata(direct.evidence, direct.leaf, direct.proof)).toBe(v.submitCalldata);
    const relayed = await history.deliverableLeaf({ ...query, leafHash: v.secondLeafHash });
    expect(relayLeafCalldata(relayed.evidence, relayed.leaf, relayed.proof)).toBe(v.relayCalldata);
  });

  it("starts catch-up at any head, returns nothing at the target and never walks backwards", async () => {
    const history = offline(await synced());
    await expect(history.successors(safe, v.successor0Head, v.successor1Head).then((u) => u.map((x) => x.bytes)))
      .resolves.toEqual([v.successor1]);
    await expect(history.successors(safe, v.successor1Head, v.successor1Head)).resolves.toEqual([]);
    await expect(history.successors(safe, v.successor1Head, v.activationHead)).rejects.toThrow("is not an ancestor");
    await expect(history.successors(safe, zeroHash, v.successor1Head)).rejects.toThrow("initialized authority heads");
    await expect(history.successors(lone, v.activationHead, v.successor1Head)).rejects.toThrow("is not an ancestor");
  });

  it("has no selection for a Safe it holds nothing of", async () => {
    const history = offline(await synced());
    const selection = await history.selection(transmitter);
    expect(selection).toEqual({ updateHead: zeroHash, authorityHash: zeroHash });
    await expect(history.witness(transmitter, selection)).resolves.toEqual({ nodes: [] });
  });

  it("fails on a link missing from the archive, then recovers when the archive is completed", async () => {
    // A sync interrupted after block 2 holds the activation and not the successors published in block 3.
    const at = join(directory, "interrupted");
    const partial = await synced({}, 2n, at);
    await expect(offline(partial).successors(safe, v.activationHead, v.successor1Head)).rejects.toThrow("is not an ancestor");
    const [first] = logsOf(topics.published, safe);
    const gap = offline(await synced({ logs: without(first) }));
    await expect(gap.successors(safe, v.activationHead, v.successor1Head)).rejects.toThrow("is not an ancestor");
    await syncEvidenceArchive({
      rpc: recordedClient({}, END, true), directory: at, chainId, guard, fromBlock: 0n, segmentBlocks: 3n,
    });
    const complete = offline(await EvidenceArchive.open(at, { chainId, guard }));
    await expect(complete.successors(safe, v.activationHead, v.successor1Head)).resolves.toHaveLength(2);
  });

  it("rejects an altered publication even though its hash comes from the same logs", async () => {
    const { evidence, newGraph, childUpdates } = decodeAuthoritySubmission(v.successor0);
    const changed = { nodes: newGraph.nodes.map((n, i) => i ? n : { ...n, record: { ...n.record, threshold: 1n } }) };
    const inputs = signedReceiverAbi.find((e) => e.type === "function" && e.name === "submitAuthority")!.inputs;
    const bytes = encodeAbiParameters(inputs as never, [evidence, changed, childUpdates] as never);
    const [first] = logsOf(topics.published, safe);
    const history = offline(await synced({ logs: replace(first, { data: encodeAbiParameters([{ type: "bytes" }], [bytes]) }) }));
    await expect(history.successors(safe, v.activationHead, v.successor1Head))
      .rejects.toThrow("graph differs from the signed authority hash");
  });

  it("needs the supplied graph and an archived approval to deliver a leaf", async () => {
    const history = offline(await synced());
    await expect(history.deliverableLeaf({ ...query, authority: decodeAuthorityGraph(v.activationGraph), leafHash: v.firstLeafHash }))
      .rejects.toThrow("no usable registration");
    await expect(history.deliverableLeaf({ ...query, authority: decodeAuthorityGraph(v.loneGraph), leafHash: v.firstLeafHash }))
      .rejects.toThrow("missing RootRegistrationPublished");
    await expect(history.deliverableLeaf({ ...query, authority: { nodes: [] }, leafHash: v.firstLeafHash }))
      .rejects.toThrow("authority graph is empty");
    const withoutApprovals = offline(await synced({ call: noLiveApproval }));
    await expect(withoutApprovals.deliverableLeaf({ ...query, leafHash: v.firstLeafHash }))
      .rejects.toThrow("no archived approval");
    await expect(history.deliverableLeaf({ ...query, leafHash: zeroHash })).rejects.toThrow("no leaf");
  });

  it("cannot be opened on an empty archive", async () => {
    const empty = await EvidenceArchive.create(join(directory, "empty"), { chainId, guard, fromBlock: 0n });
    expect(() => offline(empty)).toThrow("holds no blocks");
  });
});

describe("archive commands", () => {
  const config = (at: string) => ({ directory: at, chainId: "10", guard, guardFromBlock: "0", rpcEnv: "SOURCE_RPC_URL" });
  const BASE = 8453;

  async function setup() {
    const at = join(directory, "cli");
    const archive = await synced({}, END, at);
    const { leaf } = await source(archive).deliverableLeaf({ ...query, leafHash: v.firstLeafHash });
    const receiver = getAddress(sliceHex(leaf.destination, size(leaf.destination) - 20));
    expect(leaf.destination).toBe(encodeEvm(BigInt(BASE), receiver));
    const destination = (accepts = true, id = BASE) => ({
      getChainId: async () => id,
      readContract: async ({ functionName }: { functionName: string }) => ({
        isSourceTransmitter: accepts,
        selection: { updateHead: v.successor1Head, authorityHash: authorityGraphHash(chainId, receiverGraph) },
        graph: receiverGraph,
        SOURCE_AUTHORITY_GUARD: guard,
      })[functionName],
    });
    const clients = (destinationClient = destination()) => (env: string) =>
      (env === "SOURCE_RPC_URL" ? pruned() : destinationClient) as never;
    return { at, receiver, destination, clients };
  }

  it("prints witnesses, catch-up and delivery calldata", async () => {
    const { at, receiver, clients } = await setup();
    await expect(witnessFromConfig(config(at), lone, clients())).resolves.toMatchObject({ graph: v.loneGraph });
    const catchUp = await catchUpFromConfig(config(at), safe, v.activationHead, undefined, clients());
    expect(catchUp.toHead).toBe(v.successor1Head);
    expect(catchUp.updates.map((u) => u.submission)).toEqual([v.successor0, v.successor1]);
    await expect(catchUpFromConfig(config(at), safe, v.successor1Head, undefined, clients()))
      .resolves.toMatchObject({ updates: [], submitCalldata: undefined });
    const leaf = await leafFromConfig(config(at),
      { transmitter, root: v.root, leafHash: v.firstLeafHash, receiverRpcEnv: "BASE_RPC_URL", receiver }, clients());
    expect(leaf.submitCalldata).toBe(v.submitCalldata);
  });

  describe("offline", () => {
    const noSource = (destinationClient: unknown) => (env: string) => {
      if (env === "SOURCE_RPC_URL") throw new Error("the source RPC was used");
      return destinationClient as never;
    };
    const args = (receiver: string) =>
      ({ transmitter, root: v.root, leafHash: v.firstLeafHash, receiverRpcEnv: "BASE_RPC_URL", receiver });

    it("prints witnesses, catch-up and the direct submission without the source chain", async () => {
      const { at, receiver, destination } = await setup();
      const clients = noSource(destination());
      const witness = await witnessFromConfig(config(at), lone, clients, { offline: true });
      expect(witness).toMatchObject({ graph: v.loneGraph, archiveCursor: "20", checked: "archive only" });
      expect(witness).not.toHaveProperty("sourceBlock");
      expect(witness.note).toContain("not confirmed by the chain");

      const catchUp = await catchUpFromConfig(config(at), safe, v.activationHead, undefined, clients, { offline: true });
      expect(catchUp).toMatchObject({ toHead: v.successor1Head, archiveCursor: "20", checked: "archive only" });
      expect(catchUp.updates.map((u) => u.submission)).toEqual([v.successor0, v.successor1]);
      await expect(catchUpFromConfig(config(at), safe, v.successor0Head, v.successor1Head, clients, { offline: true }))
        .resolves.toMatchObject({ updates: [{ submission: v.successor1 }] });
      await expect(catchUpFromConfig(config(at), safe, v.successor1Head, undefined, clients, { offline: true }))
        .resolves.toMatchObject({ updates: [], submitCalldata: undefined });
      await expect(catchUpFromConfig(config(at), safe, v.successor1Head, v.activationHead, clients, { offline: true }))
        .rejects.toThrow("is not an ancestor");

      const leaf = await leafFromConfig(config(at), args(receiver), clients, { offline: true });
      expect(leaf).toMatchObject({ submitCalldata: v.submitCalldata, archiveCursor: "20", checked: "archive only" });
      expect(leaf).not.toHaveProperty("relayCalldata");
    });

    it("keeps the chain-backed output as it was", async () => {
      const { at, receiver, clients } = await setup();
      const online = await leafFromConfig(config(at), args(receiver), clients());
      expect(Object.keys(online)).toEqual([
        "transmitter", "root", "leafHash", "receiver", "destinationChainId", "sourceBlock", "nonce", "relayCalldata", "submitCalldata",
      ]);
      await expect(witnessFromConfig(config(at), lone, clients())).resolves.not.toHaveProperty("checked");
    });

    it("refuses a Safe it holds nothing of, a receiver of another guard and an archive it cannot read", async () => {
      const { at, receiver, destination } = await setup();
      await expect(witnessFromConfig(config(at), transmitter, noSource(destination()), { offline: true }))
        .rejects.toThrow("has no selected authority");
      const elsewhere = (id = BASE) => ({ ...destination(true, id), readContract: async (call: any) =>
        call.functionName === "SOURCE_AUTHORITY_GUARD" ? lone : destination(true, id).readContract(call) });
      await expect(leafFromConfig(config(at), args(receiver), noSource(elsewhere()), { offline: true }))
        .rejects.toThrow("follows guard");
      await expect(leafFromConfig(config(at), args(receiver), noSource(destination(false)), { offline: true }))
        .rejects.toThrow("does not accept transmitter");
      await expect(leafFromConfig(config(at), args(receiver), noSource(destination(true, 1)), { offline: true }))
        .rejects.toThrow("is not addressed to receiver");
      await expect(witnessFromConfig(config(join(directory, "absent")), lone, noSource(destination()), { offline: true }))
        .rejects.toThrow("no archive of guard");
    });

    it("prints a failure to stderr only and refuses the flag on other commands", async () => {
      const file = join(directory, "archive.json");
      await writeFile(file, JSON.stringify(config(join(directory, "absent"))));
      const argv = process.argv;
      const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
      const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        for (const command of [["witness", file, lone, "--offline"], ["sync", file, "--offline"]]) {
          process.argv = ["node", "crossecute", "archive", ...command];
          vi.resetModules();
          await import("../src/cli.js");
        }
        expect(stdout).not.toHaveBeenCalled();
        expect(stderr).toHaveBeenNthCalledWith(1, expect.stringContaining("no archive of guard"));
        expect(stderr).toHaveBeenNthCalledWith(2, expect.stringContaining("usage: crossecute"));
        expect(exit).toHaveBeenCalledTimes(2);
      } finally {
        process.argv = argv;
        vi.restoreAllMocks();
      }
    });
  });

  it("refuses another receiver, destination chain or source chain", async () => {
    const { at, receiver, destination, clients } = await setup();
    const args = { transmitter, root: v.root, leafHash: v.firstLeafHash, receiverRpcEnv: "BASE_RPC_URL", receiver };
    await expect(leafFromConfig(config(at), args, clients(destination(false)))).rejects.toThrow("does not accept transmitter");
    await expect(leafFromConfig(config(at), args, clients(destination(true, 1)))).rejects.toThrow("is not addressed to receiver");
    await expect(witnessFromConfig(config(at), lone, () => chain({ chainId: 1n }) as never)).rejects.toThrow("serves chain 1");
  });

  it("prints a failure to stderr only and exits with status 1", async () => {
    const file = join(directory, "archive.json");
    await writeFile(file, JSON.stringify(config(join(directory, "absent"))));
    const argv = process.argv;
    process.argv = ["node", "crossecute", "archive", "witness", file, lone];
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Importing the CLI runs it.
      vi.resetModules();
      await import("../src/cli.js");
      expect(stdout).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("no archive of guard"));
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    } finally {
      process.argv = argv;
      vi.restoreAllMocks();
    }
  });

  it("says whether verification reached the chain", async () => {
    const { at } = await setup();
    const lines: string[] = [];
    await verifyFromConfig(config(at), undefined, { log: (line) => lines.push(line) });
    expect(lines.at(-1)).toContain("Not checked against the chain");
    await verifyFromConfig(config(at), () => chain() as never, { log: (line) => lines.push(line) });
    expect(lines.at(-1)).toContain("match the chain");
  });
});

describe("large evidence", () => {
  const address = (n: number) => getAddress(toHex(n, { size: 20 }));
  const rootSafe = address(0x5afe);

  /** A chain of Safes, each with fifteen EOA owners and the next Safe. */
  function largeGraph(count: number): AuthorityGraph {
    return { nodes: Array.from({ length: count }, (_, i) => {
      const owners = Array.from({ length: 15 }, (_, j) => ({ owner: address(0x100000 + 16 * i + j), kind: 0 as const }));
      const lastOwner = i + 1 < count
        ? { owner: address(0x1000 + i + 1), kind: 1 as const }
        : { owner: address(0x100000 + 16 * i + 15), kind: 0 as const };
      return {
        position: i ? keccak256(toHex(i)) : zeroHash,
        record: { safe: i ? address(0x1000 + i) : rootSafe, threshold: 1n, owners: [...owners, lastOwner] },
      };
    }) };
  }

  it("keeps a graph over 64 KiB and a submission over 128 KiB byte for byte", async () => {
    const first = largeGraph(53), next = largeGraph(107);
    const activationHead = keccak256("0x01");
    const hashes = [authorityGraphHash(chainId, first), authorityGraphHash(chainId, next)];
    const data = encodeFunctionData({
      abi: sourceAuthorityGuardAbi, functionName: "selectAuthority",
      args: [{ previousUpdateHash: activationHead, newAuthorityHash: hashes[1] }],
    });
    const safeTx = {
      to: guard, value: 0n, data, operation: 0, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n, gasToken: zeroAddress,
      refundReceiver: zeroAddress, nonce: 1n,
    } as const;
    const head = signedSafeTxHash(chainId, rootSafe, safeTx);
    const submitAuthority = signedReceiverAbi.find((e) => e.type === "function" && e.name === "submitAuthority")!;
    const submission = encodeAbiParameters(submitAuthority.inputs as never,
      [{ signedSafeTx: { safeTx, signatures: concatHex([zeroHash, zeroHash, "0x1b"]) }, nestedApprovals: [] }, next, []] as never);
    const activationGraph = encodeAuthorityGraph(first);
    expect(size(activationGraph)).toBe(66_240);
    expect(size(submission)).toBeGreaterThan(128 * 1024);

    const event = (name: "AuthorityActivated" | "AuthorityPublished" | "AuthorityUpdateExecuted", updateHead: Hex) =>
      encodeEventTopics({ abi: sourceAuthorityGuardAbi, eventName: name, args: { sourceSafe: rootSafe, updateHead } }) as Hex[];
    const executed = (authorityHash: Hex) => {
      const inputs = sourceAuthorityGuardAbi.find((e) => e.type === "event" && e.name === "AuthorityUpdateExecuted")!.inputs
        .filter((i) => !("indexed" in i && i.indexed));
      return encodeAbiParameters(inputs as never, [authorityHash, "0x", []] as never);
    };
    const bytes = (value: Hex) => encodeAbiParameters([{ type: "bytes" }], [value]);
    const logs = [
      { topics: event("AuthorityActivated", activationHead), data: bytes(activationGraph) },
      { topics: event("AuthorityUpdateExecuted", activationHead), data: executed(hashes[0]) },
      { topics: event("AuthorityPublished", head), data: bytes(submission) },
      { topics: event("AuthorityUpdateExecuted", head), data: executed(hashes[1]) },
    ].map((log, logIndex) => ({ ...log, blockNumber: 1n, blockHash: zeroHash, transactionHash: zeroHash, logIndex }));
    const at = join(directory, "large");
    const archive = await EvidenceArchive.create(at, { chainId, guard, fromBlock: 0n });
    await archive.append({ fromBlock: 0n, toBlock: 2n, toBlockHash: zeroHash, logs, approvals: [] });

    const restored = await EvidenceArchive.open(at, { chainId, guard });
    await expect(verifyEvidenceArchive(restored)).resolves.toMatchObject({ safes: [{ updateHead: head, updates: 1 }] });
    const reader = new ArchivedEvidenceSource(restored, {
      getLogs: pruned().getLogs,
      readContract: (async () => keccak256(submission)) as never,
    }, 2n);
    expect((await reader.successors(rootSafe, activationHead, head))[0].bytes).toBe(submission);
    expect(encodeAuthorityGraph((await reader.activation(rootSafe, activationHead)).graph)).toBe(activationGraph);
    const alone = new OfflineEvidenceSource(restored);
    expect((await alone.successors(rootSafe, activationHead, head))[0].bytes).toBe(submission);
    expect(encodeAuthorityGraph((await alone.activation(rootSafe, activationHead)).graph)).toBe(activationGraph);
    await expect(alone.selection(rootSafe)).resolves.toEqual({ updateHead: head, authorityHash: hashes[1] });

    // Through the commands, with no source RPC.
    const config = { directory: at, chainId: "10", guard, guardFromBlock: "0", rpcEnv: "SOURCE_RPC_URL" };
    const noRpc = () => { throw new Error("the source RPC was used"); };
    const witness = await witnessFromConfig(config, rootSafe, noRpc, { offline: true });
    expect(witness.graph).toBe(encodeAuthorityGraph(next));
    expect(size(witness.graph)).toBeGreaterThan(64 * 1024);
    const catchUp = await catchUpFromConfig(config, rootSafe, activationHead, undefined, noRpc, { offline: true });
    expect(catchUp.updates.map((u) => u.submission)).toEqual([submission]);
    expect(catchUp.submitCalldata).toBeDefined();
  });
});
