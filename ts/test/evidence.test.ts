import {
  type Hex, concatHex, decodeAbiParameters, decodeFunctionResult, encodeAbiParameters, encodeFunctionData,
  encodeFunctionResult, parseAbi, sliceHex, toHex, zeroHash,
} from "viem";
import { describe, expect, it } from "vitest";
import {
  EvidenceSource, InvalidSignedEvidence, crossecuteGuardAbi, decodeAuthorityGraph, decodeExecutionLeaf,
  encodeExecutionLeaf, relayLeafCalldata, safeSignatureEntries, signedTransmitterAbi, submitLeafCalldata,
  verifyDispatchProof,
} from "../src/index.js";
import {
  type Log, type RecordedCall, type Tamper, chainId, child, flipByte, guard, lone, receiverGraph, recordedClient,
  replace, topics, transmitter, v, vector, without,
} from "./evidenceVector.js";

const source = (tamper?: Tamper, blockNumber = 100n) =>
  new EvidenceSource(recordedClient(tamper, blockNumber), chainId, guard, blockNumber, 0n, 3n);
const leafLogs = (root: Hex) => vector.logs.filter((l) => l.topics[0] === topics.leaf && l.topics[1] === root);
const registrationLogs = (root: Hex) =>
  vector.logs.filter((l) => l.topics[0] === topics.registration && l.topics[2] === root);
const approvalSelector = sliceHex(encodeFunctionData({
  abi: crossecuteGuardAbi, functionName: "getApproval", args: [child, zeroHash],
}), 0, 4);
const falseWord = toHex(0, { size: 32 });
const answer = (functionData: Hex, result: Hex) => (c: RecordedCall) => c.data === functionData ? { ...c, result } : c;

describe("published leaves", () => {
  const logs = leafLogs(v.root);
  const blocks = [...new Set(logs.map((l) => l.blockNumber))];
  const latest = logs.filter((l) => l.blockNumber === blocks.at(-1));
  const isPublished = encodeFunctionData({ abi: crossecuteGuardAbi, functionName: "isPublished", args: [v.root] });

  it("rebuilds the latest publication, keeping bytes that are not leaves", async () => {
    const publication = await source().publication(v.root);
    expect(publication.blockNumber).toBe(BigInt(blocks.at(-1)!));
    expect(publication.leaves.map(({ hash }) => hash)).toEqual([v.firstLeafHash, v.junkLeafHash, v.secondLeafHash]);
    const [first, junk, second] = publication.leaves;
    expect(junk).toEqual({ bytes: "0xdeadbeef", hash: v.junkLeafHash, leaf: undefined });
    expect([first.leaf!.nonce, second.leaf!.nonce]).toEqual([0n, 1n]);
    expect(encodeExecutionLeaf(first.leaf!)).toBe(first.bytes);
    expect(() => decodeExecutionLeaf(concatHex([first.bytes, zeroHash]))).toThrow("noncanonical execution leaf");
  });

  it("separates two publications in one transaction where the index restarts", async () => {
    const batch = logs.filter((l) => l.blockNumber === blocks[0]);
    expect(batch).toHaveLength(6);
    const publication = await source({}, BigInt(blocks[0])).publication(v.root);
    expect(publication.leaves).toHaveLength(3);
    expect(publication.logIndex).toBe(batch[3].logIndex);
  });

  it("rejects missing leaves", async () => {
    await expect(source({ logs: without(latest[0]) }).publication(v.root)).rejects.toThrow("missing leaves");
    await expect(source({ logs: without(latest[1]) }).publication(v.root)).rejects.toThrow("missing leaves");
    await expect(source({ logs: without(latest[2]) }).publication(v.root)).rejects.toThrow("do not rebuild root");
    await expect(source({ logs: (all) => all.filter((l) => !logs.includes(l)) }).publication(v.root))
      .rejects.toThrow("missing LeafPublished");
  });

  it("rejects altered leaf bytes, an altered hash and an unpublished root", async () => {
    const bytes = replace(latest[1], { data: flipByte(latest[1].data, 96) });
    await expect(source({ logs: bytes }).publication(v.root)).rejects.toThrow("leaf hash mismatch");
    // A consistent leaf and hash pair that is not in the tree.
    const forged = replace(latest[1], { topics: latest[0].topics, data: concatHex([toHex(1, { size: 32 }), sliceHex(latest[0].data, 32)]) });
    await expect(source({ logs: forged }).publication(v.root)).rejects.toThrow("do not rebuild root");
    await expect(source({ call: answer(isPublished, falseWord) }).publication(v.root)).rejects.toThrow("is not published");
  });
});

describe("root registration", () => {
  const [signed, otherTarget] = registrationLogs(v.root);
  const query = { transmitter, root: v.root, authority: receiverGraph };
  const approvedQuery = { ...query, root: v.approvedRoot };
  const registrationType = crossecuteGuardAbi.find((e) => e.name === "RootRegistrationPublished")!.inputs[2];
  const alter = (change: (tx: any) => any) => {
    const [value] = decodeAbiParameters([registrationType], signed.data) as unknown as [any];
    return source({ logs: replace(signed, { data: encodeAbiParameters([registrationType], [change(value)] as never) }) });
  };
  const reason = async (history: EvidenceSource, q = query) => {
    const error = await history.registration(q).then(() => { throw new Error("accepted"); }, (e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidSignedEvidence);
    return (error as Error).message;
  };
  const isRegistered = encodeFunctionData({ abi: signedTransmitterAbi, functionName: "isRootRegistered", args: [v.root] });

  it("passes over a newer record for another target and collects the cached approval", async () => {
    expect(otherTarget.blockNumber).toBeGreaterThan(signed.blockNumber);
    const registration = await source().registration(query);
    expect(registration.blockNumber).toBe(BigInt(signed.blockNumber));
    expect(registration.evidence.signedSafeTx.safeTx.to).toBe(transmitter);
    expect(registration.evidence.nestedApprovals.map(({ childSafe }) => childSafe)).toEqual([child]);
  });

  it("refuses a v = 1 signature, which the receiver refuses", async () => {
    await expect(reason(source(), approvedQuery)).resolves.toContain("approved-hash signature (v = 1)");
  });

  it("refuses a record whose signed target, root or call differs", async () => {
    await expect(reason(source({ logs: without(signed) }))).resolves.toContain("signed target is");
    const data = (change: (data: Hex) => Hex) => alter((s) => ({ ...s, safeTx: { ...s.safeTx, data: change(s.safeTx.data) } }));
    await expect(reason(data((d) => flipByte(d, 35)))).resolves.toContain("does not register this root");
    await expect(reason(data((d) => flipByte(d, 0)))).resolves.toContain("does not register this root");
    for (const field of ["value", "safeTxGas", "gasPrice"]) {
      await expect(reason(alter((s) => ({ ...s, safeTx: { ...s.safeTx, [field]: 1n } })))).resolves.toContain("zero-value CALL");
    }
    await expect(reason(alter((s) => ({ ...s, safeTx: { ...s.safeTx, operation: 1 } })))).resolves.toContain("zero-value CALL");
  });

  it("refuses altered or short signatures and a graph that needs more of them", async () => {
    // The first byte of the inline child's first EOA signature.
    const altered = alter((s) => {
      const { payload } = safeSignatureEntries(s.signatures, 2n).find((e) => e.contract!.payload !== "0x")!.contract!;
      return { ...s, signatures: s.signatures.replace(payload.slice(2), flipByte(payload, 0).slice(2)) };
    });
    await expect(reason(altered)).resolves.toMatch(/is not an owner|does not recover/);
    await expect(reason(alter((s) => ({ ...s, signatures: sliceHex(s.signatures, 0, 65) }))))
      .resolves.toContain("shorter than the threshold");
    // The activation graph predates the child's lower threshold.
    await expect(reason(source(), { ...query, authority: decodeAuthorityGraph(v.activationGraph) }))
      .resolves.toContain("shorter than the threshold");
  });

  it("refuses a graph rooted at another Safe", async () => {
    await expect(source().registration({ ...query, authority: decodeAuthorityGraph(v.loneGraph) }))
      .rejects.toThrow("wrong authority root");
  });

  it("tells a missing or foreign cached approval from a failing RPC", async () => {
    const reverted = vector.calls.find((c) => !c.ok)!.result;
    const isApproval = (c: RecordedCall) => c.data.startsWith(approvalSelector);
    await expect(reason(source({ call: (c) => isApproval(c) ? { ...c, ok: false, result: reverted } : c })))
      .resolves.toContain("the guard has no approval");
    const getApproval = { abi: crossecuteGuardAbi, functionName: "getApproval" } as const;
    const signMessage = (hash: Hex) => encodeFunctionData({
      abi: parseAbi(["function signMessage(bytes data)"]), functionName: "signMessage", args: [hash],
    });
    // The recorded approval, delegatecalled as another operation or over another hash.
    for (const change of [{ operation: 0 }, { data: signMessage(zeroHash) }, { data: "0x" as Hex }]) {
      const other = (c: RecordedCall): RecordedCall => {
        if (!isApproval(c) || !c.ok) return c;
        const real = decodeFunctionResult({ ...getApproval, data: c.result });
        const result = { ...real, safeTx: { ...real.safeTx, ...change } };
        return { ...c, result: encodeFunctionResult({ ...getApproval, result }) };
      };
      await expect(reason(source({ call: other }))).resolves.toContain("does not approve");
    }
    const offline = source({ call: (c) => { if (isApproval(c)) throw new Error("socket closed"); return c; } });
    const error = await offline.registration(query).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(InvalidSignedEvidence);
    expect(String(error)).toContain("socket closed");
  });

  it("requires the transmitter's registration and a record from its owner", async () => {
    await expect(source({ call: answer(isRegistered, falseWord) }).registration(query)).rejects.toThrow("is not registered");
    // The same record under another Safe's topic is that Safe's claim, not the owner's.
    const foreign = (logs: Log[]) => replace(signed, { topics: [signed.topics[0], toHex(BigInt(lone), { size: 32 }), v.root] })(
      without(otherTarget)(logs));
    await expect(source({ logs: foreign }).registration(query)).rejects.toThrow("missing RootRegistrationPublished");
  });
});

describe("deliverable leaf", () => {
  const query = { transmitter, root: v.root, authority: receiverGraph };

  it("builds the calldata the receiver and the source transmitter accepted", async () => {
    const history = source();
    const direct = await history.deliverableLeaf({ ...query, leafHash: v.firstLeafHash });
    expect(submitLeafCalldata(direct.evidence, direct.leaf, direct.proof)).toBe(v.submitCalldata);
    const relayed = await history.deliverableLeaf({ ...query, leafHash: v.secondLeafHash });
    expect(relayLeafCalldata(relayed.evidence, relayed.leaf, relayed.proof)).toBe(v.relayCalldata);
    expect(verifyDispatchProof(relayed.leafHash, relayed.proof, v.root)).toBe(true);
  });

  it("refuses a hash outside the tree, bytes that are not a leaf and an unusable registration", async () => {
    await expect(source().deliverableLeaf({ ...query, leafHash: zeroHash })).rejects.toThrow("no leaf");
    await expect(source().deliverableLeaf({ ...query, leafHash: v.junkLeafHash }))
      .rejects.toThrow("not an execution leaf");
    await expect(source().deliverableLeaf({ ...query, root: v.approvedRoot, leafHash: v.approvedLeafHash }))
      .rejects.toThrow("approved-hash signature");
  });
});
