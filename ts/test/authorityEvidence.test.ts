import { type Hex, concatHex, encodeAbiParameters, encodeFunctionData, keccak256, size, zeroHash } from "viem";
import { describe, expect, it } from "vitest";
import {
  type AuthorityGraph, AuthoritySource, authorityGraphHash, decodeAuthorityGraph, decodeAuthoritySubmission,
  encodeAuthorityGraph, signedReceiverAbi, sourceAuthorityGuardAbi,
} from "../src/index.js";
import {
  type Tamper, chainId, flipByte, guard, lone, receiverGraph, recordedClient, replace, safe, topics, v, vector, without,
} from "./evidenceVector.js";

const source = (tamper?: Tamper) => new AuthoritySource(recordedClient(tamper), chainId, guard, 100n, 0n, 3n);

describe("activation graph", () => {
  const log = vector.logs.find((l) => l.topics[0] === topics.activated && BigInt(l.topics[1]) === BigInt(safe))!;
  const executed = vector.logs.find((l) => l.topics[0] === topics.executed && l.topics[2] === v.activationHead)!;
  const logData = (graph: Hex) => encodeAbiParameters([{ type: "bytes" }], [graph]);
  const graph = decodeAuthorityGraph(v.activationGraph);

  it("reads the graph and checks it against AuthorityUpdateExecuted", async () => {
    const activation = await source().activation(safe, v.activationHead);
    expect(encodeAuthorityGraph(activation.graph)).toBe(v.activationGraph);
    expect(activation.authorityHash).toBe(authorityGraphHash(chainId, graph));
    expect(activation.blockNumber).toBe(BigInt(log.blockNumber));
  });

  it("witnesses a selection with the graph the guard kept when an earlier stage was replaced", async () => {
    const history = source();
    const selection = await history.selection(lone);
    await expect(history.witness(lone, selection)).resolves.toEqual(decodeAuthorityGraph(v.loneGraph));
  });

  it("rejects a graph that does not hash to the recorded or selected authority", async () => {
    const changed: AuthorityGraph = {
      nodes: graph.nodes.map((n, i) => i ? { ...n, record: { ...n.record, threshold: 1n } } : n),
    };
    const history = source({ logs: replace(log, { data: logData(encodeAuthorityGraph(changed)) }) });
    await expect(history.activation(safe, v.activationHead)).rejects.toThrow("witness hash mismatch");
    await expect(source().activation(safe, v.activationHead, zeroHash)).rejects.toThrow("witness hash mismatch");
    await expect(source().witness(lone, { updateHead: (await source().selection(lone)).updateHead, authorityHash: zeroHash }))
      .rejects.toThrow("witness hash mismatch");
  });

  it("rejects another Safe's graph even when its hash matches", async () => {
    const other = decodeAuthorityGraph(v.loneGraph);
    const history = source({ logs: replace(log, { data: logData(v.loneGraph) }) });
    await expect(history.activation(safe, v.activationHead, authorityGraphHash(chainId, other)))
      .rejects.toThrow("wrong authority root");
  });

  it("rejects bytes other than the graph's own encoding", async () => {
    const padded = concatHex([v.activationGraph, zeroHash]);
    await expect(source({ logs: replace(log, { data: logData(padded) }) }).activation(safe, v.activationHead))
      .rejects.toThrow("noncanonical authority graph");
  });

  it("names the log the RPC is missing", async () => {
    await expect(source({ logs: without(log) }).activation(safe, v.activationHead))
      .rejects.toThrow("missing AuthorityActivated");
    await expect(source({ logs: without(executed) }).activation(safe, v.activationHead))
      .rejects.toThrow("missing AuthorityUpdateExecuted");
  });
});

describe("authority successors", () => {
  const first = vector.logs.find((l) => l.topics[0] === topics.published && l.topics[2] === v.successor0Head)!;

  it("walks the real publications from the activation head", async () => {
    const history = source();
    const updates = await history.successors(safe, v.activationHead, v.successor1Head);
    expect(updates.map(({ bytes }) => bytes)).toEqual([v.successor0, v.successor1]);
    expect(updates.map(({ updateHead }) => updateHead)).toEqual([v.successor0Head, v.successor1Head]);
    const selection = await history.selection(safe);
    await expect(history.witness(safe, selection)).resolves.toEqual(updates[1].newGraph);
    expect(updates[1].newGraph).toEqual(receiverGraph);
  });

  it("rejects a graph its signed update does not name, even when the publication hash agrees", async () => {
    const { evidence, newGraph, childUpdates } = decodeAuthoritySubmission(v.successor0);
    const changed = { nodes: newGraph.nodes.map((n, i) => i ? n : { ...n, record: { ...n.record, threshold: 1n } }) };
    const inputs = signedReceiverAbi.find((e) => e.type === "function" && e.name === "submitAuthority")!.inputs;
    const bytes = encodeAbiParameters(inputs as never, [evidence, changed, childUpdates] as never);
    const published = encodeFunctionData({
      abi: sourceAuthorityGuardAbi, functionName: "publishedAuthority", args: [safe, v.successor0Head],
    });
    const history = source({
      logs: replace(first, { data: encodeAbiParameters([{ type: "bytes" }], [bytes]) }),
      call: (c) => c.data === published ? { ...c, result: keccak256(bytes) } : c,
    });
    await expect(history.successors(safe, v.activationHead, v.successor1Head))
      .rejects.toThrow("graph differs from the signed authority hash");
  });

  it("rejects an altered or missing publication", async () => {
    const altered = replace(first, { data: flipByte(first.data, size(first.data) - 200) });
    await expect(source({ logs: altered }).successors(safe, v.activationHead, v.successor1Head))
      .rejects.toThrow("publication hash mismatch");
    await expect(source({ logs: without(first) }).successors(safe, v.activationHead, v.successor1Head))
      .rejects.toThrow("missing AuthorityPublished");
  });
});

