import { type Address, type Hex } from "viem";
import { type Codec } from "./codec.js";
import { type Call } from "./encoding.js";
import { type MerklePackage } from "./merkle.js";
import { scaffoldInputCodecs } from "./scaffoldKinds.js";
import { type AuthorityGraph } from "./signed.js";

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

export { rpcEnvName } from "./json.js";

/* =============================== input JSON =============================== */

/**
 * The canonical input file: compact JSON with decimal-string integers, checksummed addresses and lowercase
 * hex, then a newline. The kind's script re-serializes what it parsed and refuses any other text
 * (`ProposalJson`), so this function and the Solidity writers must agree byte for byte.
 */
export function serializeScaffoldInput(input: ScaffoldInput): string {
  return JSON.stringify((scaffoldInputCodecs[input.kind] as Codec<ScaffoldInput>).write(input, "input")) + "\n";
}

/** Reads an input file strictly and refuses any text but its canonical serialization. */
export function parseScaffoldInput(json: string): ScaffoldInput {
  const raw: unknown = JSON.parse(json);
  const kind = (raw as { kind?: unknown } | null)?.kind;
  if (typeof kind !== "string" || !Object.hasOwn(scaffoldScripts, kind)) {
    throw new Error(`input.kind: not one of ${Object.keys(scaffoldScripts).join(", ")}`);
  }
  const input = scaffoldInputCodecs[kind as ScaffoldKind].read(raw, "input");
  if (serializeScaffoldInput(input) !== json) throw new Error("input is not in canonical form");
  return input;
}
