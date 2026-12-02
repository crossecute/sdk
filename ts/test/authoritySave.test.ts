import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Address, type Hex, concatHex, decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, parseAbi, toHex, zeroHash,
} from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AuthorityGraph, type AuthorityProposal, type AuthoritySubmissionRecord, type ChildUpdate, type NestedSafeApproval,
  EvidenceArchive, authorityExecution, authorityGraphHash, authoritySubmissionRecord, buildAuthorityProposal, decodeAuthoritySubmission,
  loadAuthoritySubmission, prepareAuthorityExecution, rebuildAuthorityProposal, safeTxHashes, saveAuthoritySubmission, signedDispatchTx, signedReceiverAbi,
} from "../src/index.js";
import { writeOnce } from "../src/files.js";

const address = (n: number) => toHex(n, { size: 20 }) as Address;
const [safe, guard, multicall, owner, newOwner, child] = Array.from({ length: 6 }, (_, i) => address(i + 2));
const chainId = 10n;
const oldHead = toHex(1, { size: 32 });
const signature = concatHex([toHex(1, { size: 64 }), "0x1b"]);
const otherSignature = concatHex([toHex(3, { size: 64 }), "0x1c"]);
const graphFor = (safe: Address, owner: Address): AuthorityGraph => ({
  nodes: [{ position: zeroHash, record: { safe, owners: [{ owner, kind: 0 }], threshold: 1n } }],
});
const graph = graphFor(safe, owner);
const selection = { updateHead: oldHead, authorityHash: authorityGraphHash(chainId, graph) };
const base = { chainId, safe, guard, nonce: 8n, selection, currentGraph: graph };
const fields = signedReceiverAbi.find((entry) => entry.name === "submitAuthority")!.inputs;
const swap = encodeFunctionData({
  abi: parseAbi(["function swapOwner(address previousOwner,address oldOwner,address newOwner)"]),
  functionName: "swapOwner", args: [address(1), owner, newOwner],
});

const select = (childUpdates: readonly ChildUpdate[] = []) => buildAuthorityProposal({
  ...base, newGraph: graph, action: { kind: "select" }, childUpdates,
});
const ownership = () => buildAuthorityProposal({
  ...base, newGraph: graphFor(safe, newOwner), action: { kind: "ownership", multiSend: multicall, mutations: [swap] },
});
const activation = () => buildAuthorityProposal({
  ...base, selection: { updateHead: zeroHash, authorityHash: zeroHash }, currentGraph: { nodes: [] }, newGraph: graph,
  action: { kind: "activate" },
});

const approval: NestedSafeApproval = {
  childSafe: child, messageHash: toHex(9, { size: 32 }),
  approval: { safeTx: signedDispatchTx(chainId, child, guard, 1n, "0x").tx, signatures: signature },
};
const childUpdate: ChildUpdate = {
  sourceSafe: child,
  evidence: { signedSafeTx: { safeTx: signedDispatchTx(chainId, child, guard, 2n, "0x1234").tx, signatures: otherSignature }, nestedApprovals: [] },
  newRecord: graphFor(child, owner).nodes[0].record,
  newGraphEntries: [{ recordHash: toHex(5, { size: 32 }), position: toHex(6, { size: 32 }) }],
};

const aggregate = parseAbi(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])"]);
const exec = parseAbi(["function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures) payable returns (bool)"]);
const simulated = (success = true) => encodeFunctionResult({
  abi: aggregate, functionName: "aggregate3", result: [
    { success: true, returnData: "0x" },
    { success, returnData: encodeFunctionResult({ abi: exec, functionName: "execTransaction", result: true }) },
  ],
});

function prepare(directory: string, proposal: AuthorityProposal, rpc = { readContract: vi.fn().mockResolvedValue(undefined), call: vi.fn().mockResolvedValue({ data: simulated() }) }, portableSignatures = signature, nestedApprovals: NestedSafeApproval[] = []) {
  return prepareAuthorityExecution({
    rpc, proposal, multicall, portableSignatures, nestedApprovals,
    collectLiveSignatures: async () => { throw new Error("unexpected live signatures"); },
    saveSubmission: (record) => saveAuthoritySubmission(directory, record),
  });
}

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "crossecute-submission-")); });
afterEach(() => rm(directory, { recursive: true, force: true }));
const keyOf = ({ chainId, guard, updateHead }: AuthoritySubmissionRecord) => ({ chainId, guard, updateHead });

describe("saved authority submissions", () => {
  it.each([["select", select], ["ownership", ownership]])("saves the %s submission the guard will publish", async (_, build) => {
    const proposal = build();
    const call = await prepare(directory, proposal, undefined, signature, [approval]);
    const evidence = { signedSafeTx: { safeTx: proposal.envelope.tx, signatures: signature }, nestedApprovals: [approval] };
    const bytes = encodeAbiParameters(fields, [evidence, proposal.newGraph, proposal.childUpdates]);
    const record = { chainId, guard, safe, updateHead: safeTxHashes(proposal.envelope).safeTxHash, bytes };
    expect(call.target).toBe(multicall);

    const saved = await loadAuthoritySubmission(directory, keyOf(record));
    expect(saved).toMatchObject(record);
    expect(saved).toMatchObject(decodeAuthoritySubmission(bytes));
    expect(saved.evidence.signedSafeTx.signatures).toBe(signature);
    expect(saved.evidence.nestedApprovals).toEqual([approval]);
    expect(saved.previousUpdateHash).toBe(oldHead);
    expect(decodeFunctionData({ abi: signedReceiverAbi, data: saved.submitCalldata })).toMatchObject({
      functionName: "submitAuthority", args: [saved.evidence, saved.newGraph, saved.childUpdates],
    });
  });

  it("writes the lowercase bytes the guard emits whatever the case of the signatures", async () => {
    const proposal = select();
    const mixed = `0x${"aB".repeat(65)}` as Hex;
    const record = authoritySubmissionRecord(proposal, mixed);
    expect(record.bytes).toBe(record.bytes.toLowerCase());
    await saveAuthoritySubmission(directory, record);
    await saveAuthoritySubmission(directory, authoritySubmissionRecord(proposal, mixed.toLowerCase() as Hex));
    expect((await loadAuthoritySubmission(directory, keyOf(record))).evidence.signedSafeTx.signatures).toBe(mixed.toLowerCase());
  });

  it("keeps child updates in the saved bytes", async () => {
    const proposal = select([childUpdate]);
    await prepare(directory, proposal);
    const record = authoritySubmissionRecord(proposal, signature);
    expect((await loadAuthoritySubmission(directory, keyOf(record))).childUpdates).toEqual([childUpdate]);
  });

  it("saves only after the simulation succeeds and before the call is returned", async () => {
    const proposal = select();
    const order: string[] = [];
    const rpc = {
      readContract: vi.fn().mockResolvedValue(undefined),
      call: vi.fn().mockImplementation(async () => { order.push("simulate"); return { data: simulated() }; }),
    };
    const call = await prepareAuthorityExecution({
      rpc, proposal, multicall, portableSignatures: signature, collectLiveSignatures: async () => signature,
      saveSubmission: async () => { order.push("save"); },
    });
    expect(order).toEqual(["simulate", "save"]);
    expect(call.target).toBe(multicall);
  });

  it("saves nothing when the simulation or a signature check fails", async () => {
    const proposal = select();
    const failing = (rpc: object) => prepare(directory, proposal, rpc as never);
    await expect(failing({ readContract: vi.fn().mockResolvedValue(undefined), call: vi.fn().mockResolvedValue({ data: simulated(false) }) }))
      .rejects.toThrow("atomic authority simulation failed");
    await expect(failing({ readContract: vi.fn().mockResolvedValue(undefined), call: vi.fn().mockResolvedValue({ data: undefined }) }))
      .rejects.toThrow("no simulation result");
    await expect(failing({ readContract: vi.fn().mockRejectedValue(new Error("RPC disconnected")), call: vi.fn() }))
      .rejects.toThrow("RPC disconnected");
    expect(await readdir(directory)).toEqual([]);
  });

  it("accepts the same submission twice and refuses different bytes for the same Safe transaction", async () => {
    const proposal = select();
    await prepare(directory, proposal);
    const record = authoritySubmissionRecord(proposal, signature);
    const path = await saveAuthoritySubmission(directory, record);
    const written = await readFile(path, "utf8");
    await prepare(directory, proposal);

    await expect(prepare(directory, proposal, undefined, otherSignature)).rejects.toThrow("conflicting archive file");
    expect(await readFile(path, "utf8")).toBe(written);
    expect((await readdir(join(path, ".."))).filter((name) => name.startsWith(".tmp-"))).toEqual([]);
  });

  it("does not save an activation, which publishes no submission", async () => {
    const proposal = activation();
    const saveSubmission = vi.fn();
    const rpc = { readContract: vi.fn().mockResolvedValue(undefined), call: vi.fn().mockResolvedValue({ data: simulated() }) };
    await prepareAuthorityExecution({
      rpc, proposal, multicall, portableSignatures: signature, collectLiveSignatures: async () => signature, saveSubmission,
    });
    expect(saveSubmission).not.toHaveBeenCalled();
    expect(() => authoritySubmissionRecord(proposal, signature)).toThrow("activation publishes no authority submission");
  });

  it("refuses to save or load a submission that is not what its key says", async () => {
    const proposal = select();
    const record = authoritySubmissionRecord(proposal, signature);
    await expect(saveAuthoritySubmission(directory, { ...record, updateHead: toHex(7, { size: 32 }) }))
      .rejects.toThrow("wrong Safe transaction hash");
    await expect(saveAuthoritySubmission(directory, { ...record, bytes: `${record.bytes}00` }))
      .rejects.toThrow();
    await expect(saveAuthoritySubmission(directory, { ...record, safe: address(30) })).rejects.toThrow();
    expect(await readdir(directory)).toEqual([]);

    const path = await saveAuthoritySubmission(directory, record);
    await expect(loadAuthoritySubmission(directory, { ...keyOf(record), chainId: 11n })).rejects.toThrow();
    const text = await readFile(path, "utf8");
    await writeFile(path, text.replace(record.bytes.slice(2, 10), "ffffffff"));
    await expect(loadAuthoritySubmission(directory, keyOf(record))).rejects.toThrow("corrupt archive file");

    const other = authoritySubmissionRecord(select(), otherSignature);
    await writeOnce(join(path, "..", `${toHex(7, { size: 32 })}.json`), {
      version: "1", chainId: "10", guard, safe, updateHead: toHex(7, { size: 32 }), submission: other.bytes,
    });
    await expect(loadAuthoritySubmission(directory, { ...keyOf(record), updateHead: toHex(7, { size: 32 }) }))
      .rejects.toThrow("wrong Safe transaction hash");
  });

  it("can share a directory with the evidence archive", async () => {
    const scope = { chainId, guard, fromBlock: 5n };
    const archive = await EvidenceArchive.create(directory, scope);
    await archive.append({ fromBlock: 5n, toBlock: 9n, toBlockHash: toHex(9, { size: 32 }), logs: [], approvals: [] });
    const record = authoritySubmissionRecord(select(), signature);
    await saveAuthoritySubmission(directory, record);
    expect((await EvidenceArchive.open(directory, scope)).cursor).toBe(9n);
    expect((await loadAuthoritySubmission(directory, keyOf(record))).bytes).toBe(record.bytes);
  });

  it("rejects a malformed key before touching any file, and matches keys by value, not by hex case", async () => {
    const record = authoritySubmissionRecord(select(), signature);
    const path = await saveAuthoritySubmission(directory, record);
    const upper = (hex: Hex) => `0x${hex.slice(2).toUpperCase()}` as Hex;
    await expect(loadAuthoritySubmission(directory, { ...keyOf(record), updateHead: "../../../etc/passwd" as Hex }))
      .rejects.toThrow("not a 32-byte hex word");
    await expect(loadAuthoritySubmission(directory, { ...keyOf(record), guard: "../x" as Address })).rejects.toThrow("not an address");
    await expect(loadAuthoritySubmission(directory, { ...keyOf(record), chainId: "../x" as unknown as bigint }))
      .rejects.toThrow("not a decimal string");
    await expect(loadAuthoritySubmission(directory, { ...keyOf(record), updateHead: upper(record.updateHead) }))
      .resolves.toMatchObject({ bytes: record.bytes });
    await expect(saveAuthoritySubmission(directory, { ...record, updateHead: "../x" as Hex })).rejects.toThrow("not a 32-byte hex word");
    expect(await readdir(join(path, ".."))).toEqual([`${record.updateHead}.json`]);
  });

  it("saves one file whatever the case of the hex in the record", async () => {
    const record = authoritySubmissionRecord(select(), signature);
    const upper = (hex: Hex) => `0x${hex.slice(2).toUpperCase()}` as Hex;
    const path = await saveAuthoritySubmission(directory, record);
    const written = await readFile(path, "utf8");
    await expect(saveAuthoritySubmission(directory, { ...record, updateHead: upper(record.updateHead), bytes: upper(record.bytes) }))
      .resolves.toBe(path);
    expect(await readFile(path, "utf8")).toBe(written);
    const loaded = await loadAuthoritySubmission(directory, keyOf(record));
    await expect(saveAuthoritySubmission(directory, loaded)).resolves.toBe(path);
  });

  describe("rebuilding the proposal", () => {
    const source = (updateHead = oldHead, overrides: object = {}) => ({
      chainId, guard,
      selection: vi.fn().mockResolvedValue({ updateHead, authorityHash: selection.authorityHash }),
      witness: vi.fn().mockResolvedValue(graph),
      ...overrides,
    });

    it.each([["select", select], ["ownership", ownership], ["select with a child update", () => select([childUpdate])]])(
      "prepares the same execution again from a saved %s submission", async (_, build) => {
        const proposal = build();
        const portable = signature;
        const original = authorityExecution(proposal, multicall, portable, portable, [approval]);
        await prepare(directory, proposal, undefined, portable, [approval]);
        const saved = await loadAuthoritySubmission(directory, keyOf(authoritySubmissionRecord(proposal, portable, [approval])));

        const { proposal: rebuilt, portableSignatures, nestedApprovals } = await rebuildAuthorityProposal(source(), saved);
        expect(safeTxHashes(rebuilt.envelope)).toEqual(safeTxHashes(proposal.envelope));
        expect(authorityExecution(rebuilt, multicall, portableSignatures, portableSignatures, nestedApprovals)).toEqual(original);
        // The rebuilt inputs go straight back into `prepareAuthorityExecution`, which saves the same bytes again.
        await prepareAuthorityExecution({
          rpc: { readContract: vi.fn().mockResolvedValue(undefined), call: vi.fn().mockResolvedValue({ data: simulated() }) },
          proposal: rebuilt, multicall, portableSignatures, nestedApprovals, collectLiveSignatures: async () => portableSignatures,
          saveSubmission: (record) => saveAuthoritySubmission(directory, record),
        });
      },
    );

    it("refuses a submission that is no longer the Safe's next update, or belongs elsewhere", async () => {
      const record = authoritySubmissionRecord(select(), signature);
      await expect(rebuildAuthorityProposal(source(toHex(9, { size: 32 })), record)).rejects.toThrow("no longer its next update");
      await expect(rebuildAuthorityProposal(source(oldHead, { chainId: 11n }), record)).rejects.toThrow("another chain or guard");
      await expect(rebuildAuthorityProposal(source(oldHead, { guard: address(40) }), record)).rejects.toThrow("another chain or guard");
      await expect(rebuildAuthorityProposal(source(), { ...record, safe: address(30) })).rejects.toThrow("wrong Safe transaction hash");
    });
  });
});
