import { getAddress, isAddressEqual } from "viem";
import { buildDeliveryBundle, serializeDeliveryBundle } from "./bundle.js";
import { commitPattern } from "./forgeAttest.js";
import { safeTxHashes } from "./safeTx.js";
import { SIGNED_SAFE_VERSION, type ScaffoldProposal } from "./scaffoldDerive.js";
import { rpcEnvName } from "./json.js";
import { type ScaffoldKind, scaffoldScripts, serializeScaffoldInput } from "./scaffoldInput.js";

/** The environment variable a proposal script reads its input path from (`ProposalScript.INPUT_ENV`). */
export const SCAFFOLD_INPUT_ENV = "CROSSECUTE_INPUT";
export const DEFAULT_PRODUCER_SETUP = "pnpm install --frozen-lockfile --ignore-scripts";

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
