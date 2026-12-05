import { IReceiverAuthorityAbi } from "@crossecute/protocol/abi";
import {
  type Address, type ContractFunctionReturnType, type Hex, type PublicClient, decodeAbiParameters, decodeFunctionData, decodeFunctionResult,
  encodeAbiParameters, encodeFunctionData, getAbiItem, isAddressEqual, parseAbi, sliceHex, size, toFunctionSelector, zeroHash,
} from "viem";
import { type Call } from "./encoding.js";
import { isContractRevert } from "./rpc.js";
import { multiSendAbi, multicallAbi, safeAbi } from "./safeAbi.js";
import { type SafeTxEnvelope, multiSendCalldata, safeTxHashes } from "./safeTx.js";
import {
  type AuthorityGraph, type NestedSafeApproval, authorityGraphHash, requireAuthorityGraph, signedDispatchTx, signedSafeTxHash,
} from "./signed.js";
import { signedReceiverAbi, sourceAuthorityGuardAbi } from "./signedAbi.js";

const mutationLengths = new Map(parseAbi([
  "function addOwnerWithThreshold(address owner, uint256 threshold)",
  "function removeOwner(address prevOwner, address owner, uint256 threshold)",
  "function swapOwner(address prevOwner, address oldOwner, address newOwner)",
  "function changeThreshold(uint256 threshold)",
]).map((item) => [toFunctionSelector(item), 4 + item.inputs.length * 32]));
const packedCallHeader = 1 + 20 + 32 + 32;
const registrationSize = 4 + 2 * 32;
const submitAuthority = getAbiItem({ abi: signedReceiverAbi, name: "submitAuthority" });
const submissionTypes = submitAuthority.inputs;
export type AuthoritySubmission = ReturnType<typeof decodeAuthoritySubmission>;
export type ChildUpdate = AuthoritySubmission["childUpdates"][number];
export type AuthoritySelection = ContractFunctionReturnType<typeof IReceiverAuthorityAbi, "view", "selection">;

export function decodeAuthoritySubmission(bytes: Hex) {
  const [evidence, newGraph, childUpdates] = decodeAbiParameters(submissionTypes, bytes);
  if (encodeAbiParameters(submissionTypes, [evidence, newGraph, childUpdates]) !== bytes.toLowerCase()) {
    throw new Error("noncanonical authority submission");
  }
  return { evidence, newGraph: checkedGraph(newGraph), childUpdates };
}

function checkedGraph(graph: { nodes: readonly { record: { owners: readonly { kind: number }[] } }[] }): AuthorityGraph {
  if (graph.nodes.some(({ record }) => record.owners.some(({ kind }) => kind !== 0 && kind !== 1))) {
    throw new Error("unknown authority owner kind");
  }
  return graph as AuthorityGraph;
}

/**
 * The submission `stageUpdate` stages and the guard publishes, with the key it is published under. Activation
 * publishes only its graph, in `AuthorityActivated`, so it has no submission.
 */
export type AuthoritySubmissionRecord = { chainId: bigint; guard: Address; safe: Address; updateHead: Hex; bytes: Hex };

/** The bytes `AuthorityPublished` carries once the proposal executes with these signatures and approvals. */
export function authoritySubmissionRecord(
  proposal: AuthorityProposal, portableSignatures: Hex, nestedApprovals: readonly NestedSafeApproval[] = [],
): AuthoritySubmissionRecord {
  const { envelope, guard, newGraph, childUpdates } = proposal;
  if (isActivation(proposal)) throw new Error("an activation publishes no authority submission");
  const evidence = { signedSafeTx: { safeTx: envelope.tx, signatures: portableSignatures }, nestedApprovals };
  const bytes = encodeAbiParameters(submissionTypes, [evidence, newGraph, childUpdates]).toLowerCase() as Hex;
  return { chainId: envelope.chainId, guard, safe: envelope.safe, updateHead: safeTxHashes(envelope).safeTxHash, bytes };
}

function isActivation({ envelope: { tx }, guard }: AuthorityProposal): boolean {
  return tx.operation === 0 && isAddressEqual(tx.to, guard) &&
    decodeFunctionData({ abi: sourceAuthorityGuardAbi, data: tx.data }).functionName === "activate";
}

/**
 * Decodes `bytes` and checks what the guard checks before it publishes: the signed transaction hashes to
 * `updateHead`, names a recognized update, and that update's authority hash is the new graph's.
 */
export function checkedAuthoritySubmission({ chainId, guard, safe, updateHead, bytes }: AuthoritySubmissionRecord) {
  const submission = decodeAuthoritySubmission(bytes);
  if (signedSafeTxHash(chainId, safe, submission.evidence.signedSafeTx.safeTx) !== updateHead) {
    throw new Error(`authority submission has the wrong Safe transaction hash for ${updateHead}`);
  }
  requireAuthorityGraph(submission.newGraph, safe);
  const update = authorityUpdate(submission, guard);
  if (authorityGraphHash(chainId, submission.newGraph) !== update.newAuthorityHash) {
    throw new Error(`authority submission graph differs from the signed authority hash for ${updateHead}`);
  }
  return { ...submission, previousUpdateHash: update.previousUpdateHash };
}

/** Source data for the Safe proposal and its atomic outer execution. */
export type AuthorityProposal = {
  envelope: SafeTxEnvelope;
  guard: Address;
  currentGraph: AuthorityGraph;
  newGraph: AuthorityGraph;
  childUpdates: readonly ChildUpdate[];
};

export type AuthorityAction =
  | { kind: "activate" }
  | { kind: "select" }
  | { kind: "ownership"; multiSend: Address; mutations: readonly Hex[] };

export function buildAuthorityProposal({
  chainId, safe, nonce, guard, selection, currentGraph, newGraph, action, childUpdates = [],
}: {
  chainId: bigint;
  safe: Address;
  nonce: bigint;
  guard: Address;
  selection: AuthoritySelection;
  currentGraph: AuthorityGraph;
  newGraph: AuthorityGraph;
  action: AuthorityAction;
  childUpdates?: readonly ChildUpdate[];
}): AuthorityProposal {
  requireAuthorityGraph(newGraph, safe);
  const newAuthorityHash = authorityGraphHash(chainId, newGraph);
  if (action.kind === "activate") {
    if (selection.authorityHash !== zeroHash || selection.updateHead !== zeroHash ||
        currentGraph.nodes.length || childUpdates.length) throw new Error("activation requires an empty selection and witness");
    const data = encodeFunctionData({ abi: sourceAuthorityGuardAbi, functionName: "activate", args: [newAuthorityHash] });
    return { envelope: signedDispatchTx(chainId, safe, guard, nonce, data), guard, currentGraph, newGraph, childUpdates };
  }
  requireAuthorityGraph(currentGraph, safe);
  if (selection.updateHead === zeroHash || authorityGraphHash(chainId, currentGraph) !== selection.authorityHash) {
    throw new Error("authority witness does not match the source selection");
  }
  const update = { previousUpdateHash: selection.updateHead, newAuthorityHash };
  if (action.kind === "select") {
    const data = encodeFunctionData({ abi: sourceAuthorityGuardAbi, functionName: "selectAuthority", args: [update] });
    return { envelope: signedDispatchTx(chainId, safe, guard, nonce, data), guard, currentGraph, newGraph, childUpdates };
  }
  const mutations = action.mutations.map((data) => data.toLowerCase() as Hex);
  if (!mutations.length || mutations.some((data) => mutationLengths.get(sliceHex(data, 0, 4)) !== size(data))) {
    throw new Error("ownership changes require valid Safe owner mutations");
  }
  const registration = encodeFunctionData({
    abi: sourceAuthorityGuardAbi, functionName: "registerOwnershipChange", args: [update],
  });
  const data = multiSendCalldata([
    { to: guard, value: 0n, data: registration },
    ...mutations.map((mutation) => ({ to: safe, value: 0n, data: mutation })),
  ]);
  const envelope = signedDispatchTx(chainId, safe, action.multiSend, nonce, data);
  envelope.tx.operation = 1;
  return { envelope, guard, currentGraph, newGraph, childUpdates };
}

export function authorityExecution(
  proposal: AuthorityProposal,
  multicall: Address,
  liveSignatures: Hex,
  portableSignatures: Hex = liveSignatures,
  nestedApprovals: readonly NestedSafeApproval[] = [],
): Call {
  const { envelope: { safe, tx }, guard, currentGraph, newGraph, childUpdates } = proposal;
  if (tx.safeTxGas !== 0n || tx.gasPrice !== 0n) throw new Error("Safe execution must revert on failure");
  if (liveSignatures === "0x" || portableSignatures === "0x") throw new Error("missing authority signatures");
  const stage = encodeFunctionData({
    abi: sourceAuthorityGuardAbi, functionName: "stageUpdate",
    args: [safe, currentGraph, newGraph, childUpdates, portableSignatures, nestedApprovals],
  });
  const exec = encodeFunctionData({
    abi: safeAbi, functionName: "execTransaction",
    args: [tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, liveSignatures],
  });
  return { target: multicall, value: 0n, data: encodeFunctionData({
    abi: multicallAbi, functionName: "aggregate3",
    args: [[{ target: guard, callData: stage, allowFailure: false }, { target: safe, callData: exec, allowFailure: false }]],
  }) };
}

/**
 * Reuses portable signatures when the live Safe accepts them. The callback can reuse the
 * operation's existing signing workflow and is called only after a live signature revert.
 * `saveSubmission` receives the submission the guard will publish once the simulation succeeds, and a
 * rejection fails the call, so a returned transaction always has its record saved. An activation publishes
 * no submission, so it is never called for one.
 */
export async function prepareAuthorityExecution({
  rpc, proposal, multicall, portableSignatures, nestedApprovals, collectLiveSignatures, saveSubmission,
}: {
  rpc: Pick<PublicClient, "readContract" | "call">;
  proposal: AuthorityProposal;
  multicall: Address;
  portableSignatures: Hex;
  nestedApprovals?: readonly NestedSafeApproval[];
  collectLiveSignatures: (envelope: SafeTxEnvelope) => Promise<Hex>;
  saveSubmission?: (record: AuthoritySubmissionRecord) => Promise<unknown>;
}): Promise<Call> {
  const { envelope } = proposal;
  const { safeTxHash } = safeTxHashes(envelope);
  const check = (signatures: Hex) => rpc.readContract({
    address: envelope.safe, abi: safeAbi, functionName: "checkSignatures",
    args: [multicall, safeTxHash, signatures],
  });
  let live = portableSignatures;
  try {
    await check(live);
  } catch (error) {
    if (!isContractRevert(error)) throw error;
    live = await collectLiveSignatures(envelope);
    await check(live);
  }
  const execution = authorityExecution(proposal, multicall, live, portableSignatures, nestedApprovals);
  const { data } = await rpc.call({ to: execution.target, data: execution.data, value: execution.value });
  if (!data) throw new Error("atomic executor returned no simulation result");
  const results = decodeFunctionResult({ abi: multicallAbi, functionName: "aggregate3", data });
  if (results.length !== 2 || results.some(({ success }) => !success) ||
      !decodeFunctionResult({ abi: safeAbi, functionName: "execTransaction", data: results[1].returnData })) {
    throw new Error("atomic authority simulation failed");
  }
  if (saveSubmission && !isActivation(proposal)) {
    await saveSubmission(authoritySubmissionRecord(proposal, portableSignatures, nestedApprovals));
  }
  return execution;
}

/** The `AuthorityUpdate` a published submission's signed transaction authorizes. */
function authorityUpdate(submission: AuthoritySubmission, guard: Address) {
  const { to, data, operation } = submission.evidence.signedSafeTx.safeTx;
  if (operation === 0 && isAddressEqual(to, guard)) {
    const update = decodeFunctionData({ abi: sourceAuthorityGuardAbi, data });
    if (update.functionName === "selectAuthority") return update.args[0];
  }
  if (operation === 1) {
    const packed = decodeFunctionData({ abi: multiSendAbi, data });
    if (packed.functionName === "multiSend") {
      const [calls] = packed.args;
      const registration = decodeFunctionData({ abi: sourceAuthorityGuardAbi, data: sliceHex(calls, packedCallHeader, packedCallHeader + registrationSize) });
      if (registration.functionName === "registerOwnershipChange" &&
          isAddressEqual(sliceHex(calls, 1, 21), guard)) return registration.args[0];
    }
  }
  throw new Error("published submission does not contain a recognized authority successor");
}
