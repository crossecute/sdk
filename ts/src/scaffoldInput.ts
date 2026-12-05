import { type Address, type Hex, getAddress } from "viem";
import { type Call } from "./encoding.js";
import { address, array, bytesHex, callList, object, text, uint, word } from "./json.js";
import { type MerklePackage, merklePackageFromJsonObject, merklePackageToJsonObject, requireMerklePackage } from "./merkle.js";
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

export function rpcEnvName(value: string, at = "RPC environment variable"): string {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(value)) throw new Error(`${at}: invalid environment variable name ${JSON.stringify(value)}`);
  return value;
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

function graphFrom(v: unknown, at: string): AuthorityGraph {
  return {
    nodes: array(object(v, ["nodes"], at).nodes, `${at}.nodes`, (n, at) => {
      const node = object(n, ["record", "position"], at);
      const r = object(node.record, ["safe", "threshold", "owners"], `${at}.record`);
      return {
        record: {
          safe: address(r.safe, `${at}.record.safe`),
          threshold: uint(r.threshold, `${at}.record.threshold`),
          owners: array(r.owners, `${at}.record.owners`, (o, at) => {
            const owner = object(o, ["owner", "kind"], at);
            const kind = uint(owner.kind, `${at}.kind`);
            if (kind > 1n) throw new Error(`${at}.kind: not 0 or 1`);
            return { owner: address(owner.owner, `${at}.owner`), kind: Number(kind) as 0 | 1 };
          }),
        },
        position: word(node.position, `${at}.position`),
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
      destinationChainId: uint(o.destinationChainId, "destinationChainId"), calls: callList(o.calls, "calls"),
      attributes: array(o.attributes, "attributes", bytesHex), feeBufferBps: uint(o.feeBufferBps, "feeBufferBps"),
    };
  } else if (kind === "register-root") {
    const o = object(raw, [...headerKeys, "transmitter", "merkle"], "input");
    input = { kind, ...header(o), transmitter: address(o.transmitter, "transmitter"), merkle: merklePackageFromJsonObject(o.merkle) };
  } else if (kind === "signed-bootstrap") {
    const o = object(raw, [...headerKeys, "transmitter", "destinationChainId", "setupCalls", "attributes", "feeBufferBps", "authority"], "input");
    input = {
      kind, ...header(o), transmitter: address(o.transmitter, "transmitter"),
      destinationChainId: uint(o.destinationChainId, "destinationChainId"), setupCalls: callList(o.setupCalls, "setupCalls"),
      attributes: array(o.attributes, "attributes", bytesHex), feeBufferBps: uint(o.feeBufferBps, "feeBufferBps"),
      authority: graphFrom(o.authority, "authority"),
    };
  } else if (kind === "authority-relay") {
    const o = object(raw, [...headerKeys, "relays"], "input", ["multicall"]);
    input = {
      kind, ...header(o), ...(o.multicall !== undefined && { multicall: address(o.multicall, "multicall") }),
      relays: array(o.relays, "relays", (v, at) => {
        const r = object(v, ["transmitter", "destinationChainId", "destinationBlock", "destinationRpcEnv", "receiver",
          "previousHead", "previousAuthorityHash", "recipient", "submission", "attributes"], at);
        return {
          transmitter: address(r.transmitter, `${at}.transmitter`), destinationChainId: uint(r.destinationChainId, `${at}.destinationChainId`),
          destinationBlock: uint(r.destinationBlock, `${at}.destinationBlock`),
          destinationRpcEnv: rpcEnvName(text(r.destinationRpcEnv, `${at}.destinationRpcEnv`), `${at}.destinationRpcEnv`),
          receiver: address(r.receiver, `${at}.receiver`), previousHead: word(r.previousHead, `${at}.previousHead`),
          previousAuthorityHash: word(r.previousAuthorityHash, `${at}.previousAuthorityHash`),
          recipient: bytesHex(r.recipient, `${at}.recipient`), submission: bytesHex(r.submission, `${at}.submission`),
          attributes: array(r.attributes, `${at}.attributes`, bytesHex),
        };
      }),
    };
  } else {
    throw new Error(`input.kind: not one of ${Object.keys(scaffoldScripts).join(", ")}`);
  }
  if (serializeScaffoldInput(input) !== json) throw new Error("input is not in canonical form");
  return input;
}
