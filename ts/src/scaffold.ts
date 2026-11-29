import { type Address, type Hex, type PublicClient, getAddress, isAddressEqual, parseAbi, size, sliceHex, zeroHash } from "viem";
import { authorityRelayBatchEnvelope, buildAuthorityRelayProposal } from "./authority.js";
import { buildDeliveryBundle, serializeDeliveryBundle } from "./bundle.js";
import { type Call, encodeBootstrap, encodeCalls, encodeEvmChain } from "./encoding.js";
import { commitPattern } from "./forgeAttest.js";
import { address, array, bytesHex, object, text, uint, word } from "./json.js";
import { type MerklePackage, merklePackageFromJsonObject, merklePackageToJsonObject, requireMerklePackage } from "./merkle.js";
import { type SafeTx, type SafeTxEnvelope, safeTxHashes } from "./safeTx.js";
import {
  type AuthorityGraph, type SafeTxEvidence, authorityGraphHash, bootstrapCalldataSigned, encodeBootstrapBodySigned,
  registerRootCalldata, requireAuthorityGraph, sendMessageCalldataSigned, signedDispatchTx,
} from "./signed.js";
import { signedTransmitterAbi, sourceAuthorityGuardAbi } from "./signedAbi.js";

/** The environment variable a proposal script reads its input path from (`ProposalScript.INPUT_ENV`). */
export const SCAFFOLD_INPUT_ENV = "CROSSECUTE_INPUT";
/** The Safe version signed dispatch requires (`ProposalScript.SIGNED_SAFE_VERSION`). */
export const SIGNED_SAFE_VERSION = "1.5.0";
export const DEFAULT_PRODUCER_SETUP = "pnpm install --frozen-lockfile --ignore-scripts";
export const DEFAULT_FEE_BUFFER_BPS = 1000n;

/** Each kind and the SDK contract that derives it. */
export const scaffoldScripts = {
  "signed-send": "SignedSendScript",
  "register-root": "RegisterRootScript",
  "signed-bootstrap": "SignedBootstrapScript",
  "authority-relay": "AuthorityRelayScript",
} as const;
export type ScaffoldKind = keyof typeof scaffoldScripts;

/** `registry` places every transmitter the input names; each script checks them against it. */
type Header = { chainId: bigint; safe: Address; nonce: bigint; registry: Address };
export type SignedSendInput = Header & {
  kind: "signed-send"; transmitter: Address; destinationChainId: bigint; calls: readonly Call[];
  attributes: readonly Hex[]; feeBufferBps: bigint;
};
export type RegisterRootInput = Header & { kind: "register-root"; transmitter: Address; merkle: MerklePackage };
export type SignedBootstrapInput = Header & {
  kind: "signed-bootstrap"; transmitter: Address; destinationChainId: bigint; setupCalls: readonly Call[];
  attributes: readonly Hex[]; feeBufferBps: bigint; authority: AuthorityGraph;
};
export type AuthorityRelayInputEntry = {
  transmitter: Address; destinationChainId: bigint; destinationBlock: bigint; destinationRpcEnv: string;
  receiver: Address; previousHead: Hex; previousAuthorityHash: Hex; recipient: Hex; submission: Hex;
  attributes: readonly Hex[];
};
/** Without `multicall`, exactly one relay sent directly to its transmitter. */
export type AuthorityRelayInput = Header & { kind: "authority-relay"; multicall?: Address; relays: readonly AuthorityRelayInputEntry[] };
export type ScaffoldInput = SignedSendInput | RegisterRootInput | SignedBootstrapInput | AuthorityRelayInput;

/** The input, the Safe transaction the kind's script derives from it, and the Safe's version at that block. */
export type ScaffoldProposal = { input: ScaffoldInput; envelope: SafeTxEnvelope; safeVersion: string };

export type ScaffoldClaimConfig = {
  producerRepo: string;
  /** The commit that contains the input; a placeholder is written until it exists. */
  producerCommit?: string;
  producerSetup?: string;
  sourceRpcEnv: string;
  sourceBlock: bigint;
  safeNetwork: string;
  /** Relative to the producer repository's root. */
  inputPath: string;
};

export function rpcEnvName(value: string, at = "RPC environment variable"): string {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(value)) throw new Error(`${at}: invalid environment variable name ${JSON.stringify(value)}`);
  return value;
}

/**
 * `ProposalJson.outputPath`: `out/<input without .json>.safe-tx.json`. The input must be a relative path of
 * `[A-Za-z0-9._-]` segments, none `.` or `..`, ending in `.json`.
 */
export function scaffoldOutputPath(inputPath: string): string {
  const segments = inputPath.split("/");
  if (inputPath.length <= 5 || !inputPath.endsWith(".json") ||
      segments.some((s) => !/^[A-Za-z0-9._-]+$/.test(s) || /^\.{1,2}$/.test(s))) {
    throw new Error(`invalid input path ${JSON.stringify(inputPath)}: use a relative path of [A-Za-z0-9._-] segments ending in .json`);
  }
  return `out/${inputPath.slice(0, -5)}.safe-tx.json`;
}

/* =============================== input JSON =============================== */

const lower = (hex: Hex) => hex.toLowerCase() as Hex;
const callsJson = (calls: readonly Call[]) =>
  calls.map((c) => ({ target: getAddress(c.target), value: c.value.toString(), data: lower(c.data) }));
const graphJson = (graph: AuthorityGraph) => ({
  nodes: graph.nodes.map(({ record, position }) => ({
    record: {
      safe: getAddress(record.safe), threshold: record.threshold.toString(),
      owners: record.owners.map(({ owner, kind }) => ({ owner: getAddress(owner), kind: kind.toString() })),
    },
    position: lower(position),
  })),
});

function inputObject(input: ScaffoldInput): Record<string, unknown> {
  const header = {
    kind: input.kind, chainId: input.chainId.toString(), safe: getAddress(input.safe), nonce: input.nonce.toString(),
    registry: getAddress(input.registry),
  };
  switch (input.kind) {
    case "signed-send":
      return {
        ...header, transmitter: getAddress(input.transmitter), destinationChainId: input.destinationChainId.toString(),
        calls: callsJson(input.calls), attributes: input.attributes.map(lower), feeBufferBps: input.feeBufferBps.toString(),
      };
    case "register-root":
      requireMerklePackage(input.merkle);
      return { ...header, transmitter: getAddress(input.transmitter), merkle: merklePackageToJsonObject(input.merkle) };
    case "signed-bootstrap":
      return {
        ...header, transmitter: getAddress(input.transmitter), destinationChainId: input.destinationChainId.toString(),
        setupCalls: callsJson(input.setupCalls), attributes: input.attributes.map(lower),
        feeBufferBps: input.feeBufferBps.toString(), authority: graphJson(input.authority),
      };
    case "authority-relay":
      return {
        ...header, ...(input.multicall && { multicall: getAddress(input.multicall) }),
        relays: input.relays.map((r) => ({
          transmitter: getAddress(r.transmitter), destinationChainId: r.destinationChainId.toString(),
          destinationBlock: r.destinationBlock.toString(), destinationRpcEnv: rpcEnvName(r.destinationRpcEnv, "destinationRpcEnv"),
          receiver: getAddress(r.receiver), previousHead: lower(r.previousHead), previousAuthorityHash: lower(r.previousAuthorityHash),
          recipient: lower(r.recipient), submission: lower(r.submission), attributes: r.attributes.map(lower),
        })),
      };
  }
}

/**
 * The canonical input file: compact JSON with decimal-string integers, checksummed addresses and lowercase
 * hex, then a newline. The kind's script re-serializes what it parsed and refuses any other text
 * (`ProposalJson`), so this function and the Solidity writers must agree byte for byte.
 */
export function serializeScaffoldInput(input: ScaffoldInput): string {
  return JSON.stringify(inputObject(input)) + "\n";
}

function callsFrom(v: unknown, at: string): Call[] {
  return array(v, at).map((c, i) => {
    const o = object(c, ["target", "value", "data"], `${at}[${i}]`);
    return { target: address(o.target, `${at}[${i}].target`), value: uint(o.value, `${at}[${i}].value`), data: bytesHex(o.data, `${at}[${i}].data`) };
  });
}
const bytesFrom = (v: unknown, at: string) => array(v, at).map((b, i) => bytesHex(b, `${at}[${i}]`));

function graphFrom(v: unknown, at: string): AuthorityGraph {
  return {
    nodes: array(object(v, ["nodes"], at).nodes, `${at}.nodes`).map((n, i) => {
      const node = object(n, ["record", "position"], `${at}.nodes[${i}]`);
      const r = object(node.record, ["safe", "threshold", "owners"], `${at}.nodes[${i}].record`);
      return {
        record: {
          safe: address(r.safe, `${at}.nodes[${i}].record.safe`),
          threshold: uint(r.threshold, `${at}.nodes[${i}].record.threshold`),
          owners: array(r.owners, `${at}.nodes[${i}].record.owners`).map((o, j) => {
            const owner = object(o, ["owner", "kind"], `${at}.nodes[${i}].record.owners[${j}]`);
            const kind = uint(owner.kind, `${at}.nodes[${i}].record.owners[${j}].kind`);
            if (kind > 1n) throw new Error(`${at}.nodes[${i}].record.owners[${j}].kind: not 0 or 1`);
            return { owner: address(owner.owner, `${at}.nodes[${i}].record.owners[${j}].owner`), kind: Number(kind) as 0 | 1 };
          }),
        },
        position: word(node.position, `${at}.nodes[${i}].position`),
      };
    }),
  };
}

const headerKeys = ["kind", "chainId", "safe", "nonce", "registry"];

/** Reads an input file strictly and refuses any text but its canonical serialization. */
export function parseScaffoldInput(json: string): ScaffoldInput {
  const raw: unknown = JSON.parse(json);
  const kind = (raw as { kind?: unknown } | null)?.kind;
  const header = (o: Record<string, unknown>) => ({
    chainId: uint(o.chainId, "chainId"), safe: address(o.safe, "safe"), nonce: uint(o.nonce, "nonce"),
    registry: address(o.registry, "registry"),
  });
  let input: ScaffoldInput;
  if (kind === "signed-send") {
    const o = object(raw, [...headerKeys, "transmitter", "destinationChainId", "calls", "attributes", "feeBufferBps"], "input");
    input = {
      kind, ...header(o), transmitter: address(o.transmitter, "transmitter"),
      destinationChainId: uint(o.destinationChainId, "destinationChainId"), calls: callsFrom(o.calls, "calls"),
      attributes: bytesFrom(o.attributes, "attributes"), feeBufferBps: uint(o.feeBufferBps, "feeBufferBps"),
    };
  } else if (kind === "register-root") {
    const o = object(raw, [...headerKeys, "transmitter", "merkle"], "input");
    input = { kind, ...header(o), transmitter: address(o.transmitter, "transmitter"), merkle: merklePackageFromJsonObject(o.merkle) };
  } else if (kind === "signed-bootstrap") {
    const o = object(raw, [...headerKeys, "transmitter", "destinationChainId", "setupCalls", "attributes", "feeBufferBps", "authority"], "input");
    input = {
      kind, ...header(o), transmitter: address(o.transmitter, "transmitter"),
      destinationChainId: uint(o.destinationChainId, "destinationChainId"), setupCalls: callsFrom(o.setupCalls, "setupCalls"),
      attributes: bytesFrom(o.attributes, "attributes"), feeBufferBps: uint(o.feeBufferBps, "feeBufferBps"),
      authority: graphFrom(o.authority, "authority"),
    };
  } else if (kind === "authority-relay") {
    const o = object(raw, [...headerKeys, "relays"], "input", ["multicall"]);
    input = {
      kind, ...header(o), ...(o.multicall !== undefined && { multicall: address(o.multicall, "multicall") }),
      relays: array(o.relays, "relays").map((v, i) => {
        const at = `relays[${i}]`;
        const r = object(v, ["transmitter", "destinationChainId", "destinationBlock", "destinationRpcEnv", "receiver",
          "previousHead", "previousAuthorityHash", "recipient", "submission", "attributes"], at);
        return {
          transmitter: address(r.transmitter, `${at}.transmitter`), destinationChainId: uint(r.destinationChainId, `${at}.destinationChainId`),
          destinationBlock: uint(r.destinationBlock, `${at}.destinationBlock`),
          destinationRpcEnv: rpcEnvName(text(r.destinationRpcEnv, `${at}.destinationRpcEnv`), `${at}.destinationRpcEnv`),
          receiver: address(r.receiver, `${at}.receiver`), previousHead: word(r.previousHead, `${at}.previousHead`),
          previousAuthorityHash: word(r.previousAuthorityHash, `${at}.previousAuthorityHash`),
          recipient: bytesHex(r.recipient, `${at}.recipient`), submission: bytesHex(r.submission, `${at}.submission`),
          attributes: bytesFrom(r.attributes, `${at}.attributes`),
        };
      }),
    };
  } else {
    throw new Error(`input.kind: not one of ${Object.keys(scaffoldScripts).join(", ")}`);
  }
  if (serializeScaffoldInput(input) !== json) throw new Error("input is not in canonical form");
  return input;
}

/* ============================ derivation (RPC) ============================ */

export type ScaffoldRpc = Pick<PublicClient, "readContract" | "getBalance">;

const safeAbi = parseAbi([
  "function VERSION() view returns (string)",
  "function nonce() view returns (uint256)",
  "function getThreshold() view returns (uint256)",
  "function getStorageAt(uint256 offset, uint256 length) view returns (bytes)",
]);
/** Safe's `GuardManager.GUARD_STORAGE_SLOT`, as `GuardDiscovery` reads it. */
const GUARD_STORAGE_SLOT = 0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8n;

/** `ProposalScript._topUp`: what the transmitter needs on top of its balance for `fee` plus the buffer. */
export function feeTopUp(fee: bigint, bufferBps: bigint, balance: bigint): bigint {
  const needed = fee + fee * bufferBps / 10_000n;
  return needed > balance ? needed - balance : 0n;
}

/** `ProposalScript._quoteEvidence`: `threshold` 65-byte signatures with zero `r` and `s` and `v = 27`. */
export function quoteEvidence(safeTx: SafeTx, threshold: bigint): SafeTxEvidence {
  const signatures = `0x${`${"00".repeat(64)}1b`.repeat(Number(threshold))}` as Hex;
  return { signedSafeTx: { safeTx, signatures }, nestedApprovals: [] };
}

/** The Safe's installed transaction guard, as `GuardDiscovery.transactionGuard` reads it. */
export async function safeGuard(rpc: Pick<PublicClient, "readContract">, safe: Address, blockNumber: bigint): Promise<Address> {
  const slot = await rpc.readContract({ address: safe, abi: safeAbi, functionName: "getStorageAt", args: [GUARD_STORAGE_SLOT, 1n], blockNumber });
  if (size(slot) !== 32 || BigInt(sliceHex(slot, 0, 12)) !== 0n) throw new Error(`Safe ${safe} has a malformed guard slot`);
  const guard = getAddress(sliceHex(slot, 12));
  if (BigInt(guard) === 0n) throw new Error(`Safe ${safe} has no guard`);
  return guard;
}

async function signedSendEnvelope(rpc: ScaffoldRpc, input: SignedSendInput, blockNumber: bigint): Promise<SafeTxEnvelope> {
  const { chainId, safe, nonce, transmitter } = input;
  const recipient = await rpc.readContract({
    address: transmitter, abi: signedTransmitterAbi, functionName: "recipientOn", args: [input.destinationChainId], blockNumber,
  });
  const data = sendMessageCalldataSigned(recipient, encodeCalls(input.calls), input.attributes);
  const unpaid = signedDispatchTx(chainId, safe, transmitter, nonce, data);
  const threshold = await rpc.readContract({ address: safe, abi: safeAbi, functionName: "getThreshold", blockNumber });
  const fee = await rpc.readContract({
    address: transmitter, abi: signedTransmitterAbi, functionName: "quoteMessageSigned",
    args: [quoteEvidence(unpaid.tx, threshold)], blockNumber, account: safe,
  });
  const balance = await rpc.getBalance({ address: transmitter, blockNumber });
  return signedDispatchTx(chainId, safe, transmitter, nonce, data, feeTopUp(fee, input.feeBufferBps, balance));
}

async function signedBootstrapEnvelope(rpc: ScaffoldRpc, input: SignedBootstrapInput, blockNumber: bigint): Promise<SafeTxEnvelope> {
  const { chainId, safe, nonce, transmitter, authority, attributes } = input;
  const guard = await safeGuard(rpc, safe, blockNumber);
  const selection = await rpc.readContract({ address: guard, abi: sourceAuthorityGuardAbi, functionName: "selection", args: [safe], blockNumber });
  if (selection.authorityHash === zeroHash) throw new Error(`Safe ${safe} has not activated its authority`);
  if (authorityGraphHash(chainId, authority) !== selection.authorityHash) throw new Error("the graph is not the guard's selected graph");
  const body = { guard, updateHead: selection.updateHead, authority, setupCalls: encodeCalls(input.setupCalls) };
  const identifier = encodeEvmChain(input.destinationChainId);
  const data = bootstrapCalldataSigned(identifier, body, safe, attributes);
  const fee = await rpc.readContract({
    address: transmitter, abi: signedTransmitterAbi, functionName: "quoteBootstrap",
    args: [encodeBootstrap(identifier, encodeBootstrapBodySigned(body, safe)), attributes], blockNumber, account: safe,
  });
  const balance = await rpc.getBalance({ address: transmitter, blockNumber });
  return signedDispatchTx(chainId, safe, transmitter, nonce, data, feeTopUp(fee, input.feeBufferBps, balance));
}

async function authorityRelayEnvelope(rpc: ScaffoldRpc, input: AuthorityRelayInput, blockNumber: bigint): Promise<SafeTxEnvelope> {
  const { chainId, safe, nonce, multicall, relays } = input;
  if (multicall === undefined ? relays.length !== 1 : relays.length === 0) {
    throw new Error("a relay without multicall carries exactly one receiver, a batch at least one");
  }
  const receivers = new Set(relays.map((r) => `${r.destinationChainId}:${r.receiver.toLowerCase()}`));
  if (receivers.size !== relays.length) throw new Error("batch must have at most one successor per receiver");
  const envelopes = await Promise.all(relays.map((r) => buildAuthorityRelayProposal({
    rpc, chainId, safe, nonce, transmitter: r.transmitter, recipient: r.recipient, attributes: r.attributes,
    update: { bytes: r.submission }, blockNumber, quoteAccount: multicall ?? safe,
  })));
  return multicall === undefined ? envelopes[0] : authorityRelayBatchEnvelope(multicall, envelopes);
}

/**
 * Derives the Safe transaction the kind's script derives from `input` at `blockNumber` on the Safe's
 * chain, reading the same chain state. The script also checks state this function does not (each
 * transmitter against the registry, the signed conduit's owner, guard publication and registration, the
 * relayed update's predecessor, destination selections); run it before committing.
 */
export async function scaffoldProposal(rpc: ScaffoldRpc, input: ScaffoldInput, blockNumber: bigint): Promise<ScaffoldProposal> {
  const [safeVersion, current] = await Promise.all([
    rpc.readContract({ address: input.safe, abi: safeAbi, functionName: "VERSION", blockNumber }),
    rpc.readContract({ address: input.safe, abi: safeAbi, functionName: "nonce", blockNumber }),
  ]);
  if (input.nonce < current) throw new Error(`Safe nonce ${input.nonce} is spent: the Safe is at ${current}`);
  if (input.kind !== "authority-relay" && safeVersion !== SIGNED_SAFE_VERSION) {
    throw new Error(`signed dispatch needs Safe ${SIGNED_SAFE_VERSION}, not ${safeVersion}`);
  }
  let envelope: SafeTxEnvelope;
  switch (input.kind) {
    case "signed-send": envelope = await signedSendEnvelope(rpc, input, blockNumber); break;
    case "register-root":
      requireMerklePackage(input.merkle);
      envelope = signedDispatchTx(input.chainId, input.safe, input.transmitter, input.nonce, registerRootCalldata(input.merkle.root));
      break;
    case "signed-bootstrap":
      requireAuthorityGraph(input.authority, input.safe);
      envelope = await signedBootstrapEnvelope(rpc, input, blockNumber);
      break;
    case "authority-relay": envelope = await authorityRelayEnvelope(rpc, input, blockNumber); break;
  }
  return { input, envelope, safeVersion };
}

/* ================================== claim ================================= */

function tomlString(value: string, at: string): string {
  if (!/^[\x20-\x7e]*$/.test(value) || /["\\]/.test(value)) {
    throw new Error(`${at}: Forge Attest takes one-line printable strings without " or \\`);
  }
  return `"${value}"`;
}

/** `<repo path>:<contract>` of the kind's script in an ops repo that installs the SDK under node_modules. */
export function scaffoldScript(kind: ScaffoldKind): string {
  const name = scaffoldScripts[kind];
  return `node_modules/@crossecute/sdk/contracts/${name}.sol:${name}`;
}

/**
 * The Forge Attest claim every kind shares: one run of the kind's script on the pinned fork of the Safe's
 * chain, its input named in `[run.env]`, and one `safe-eip712` claim on the output with the Safe, nonce,
 * version and the hash of the proposal's envelope.
 */
export function scaffoldClaim(proposal: ScaffoldProposal, config: ScaffoldClaimConfig): string {
  const { input, envelope, safeVersion } = proposal;
  if (envelope.chainId !== input.chainId || !isAddressEqual(envelope.safe, input.safe) || envelope.tx.nonce !== input.nonce) {
    throw new Error("the envelope is not for the input's Safe, chain and nonce");
  }
  if (input.kind !== "authority-relay" && safeVersion !== SIGNED_SAFE_VERSION) {
    throw new Error(`signed dispatch needs Safe ${SIGNED_SAFE_VERSION}, not ${safeVersion}`);
  }
  if (config.producerCommit !== undefined && !commitPattern.test(config.producerCommit)) {
    throw new Error("pin the full lowercase producer commit");
  }
  const outputPath = scaffoldOutputPath(config.inputPath);
  return `producer_repo = ${tomlString(config.producerRepo, "producerRepo")}
producer_commit = ${tomlString(config.producerCommit ?? `<commit containing ${config.inputPath}>`, "producerCommit")}
producer_setup = ${tomlString(config.producerSetup ?? DEFAULT_PRODUCER_SETUP, "producerSetup")}

[[run]]
script = "${scaffoldScript(input.kind)}"
rpc_env = "${rpcEnvName(config.sourceRpcEnv, "sourceRpcEnv")}"
fork_block = "${config.sourceBlock}"

[run.env]
${SCAFFOLD_INPUT_ENV} = "${config.inputPath}"

[[run.claim]]
output_path = "${outputPath}"
input_format = "safe-eip712"
safe_network = ${tomlString(config.safeNetwork, "safeNetwork")}
safe_address = "${getAddress(envelope.safe)}"
safe_nonce = "${envelope.tx.nonce}"
safe_version = ${tomlString(safeVersion, "safeVersion")}
expected_safe_tx_hash = "${safeTxHashes(envelope).safeTxHash}"
`;
}

/**
 * The unsigned delivery bundle `crossecute signed-propose` and `signed-confirm` take, for the kinds a
 * bundle carries (`signed-send` and `register-root`, with its package). A bootstrap or an authority relay
 * has none.
 */
export function scaffoldBundle(proposal: ScaffoldProposal): string | undefined {
  const { input, envelope } = proposal;
  if (input.kind !== "signed-send" && input.kind !== "register-root") return undefined;
  const merkle = input.kind === "register-root" ? input.merkle : undefined;
  return serializeDeliveryBundle(buildDeliveryBundle({ envelope, signatures: "0x", merkle }));
}

/** The files a scaffold writes: the canonical input, its claim and, where a kind has one, the unsigned bundle. */
export function scaffoldFiles(proposal: ScaffoldProposal, config: ScaffoldClaimConfig) {
  return {
    inputPath: config.inputPath,
    input: serializeScaffoldInput(proposal.input),
    outputPath: scaffoldOutputPath(config.inputPath),
    claim: scaffoldClaim(proposal, config),
    bundle: scaffoldBundle(proposal),
    safeTxHash: safeTxHashes(proposal.envelope).safeTxHash,
  };
}
