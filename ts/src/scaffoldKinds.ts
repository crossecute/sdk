import { type Codec, type Fields, calls, constant, field, list, optional, table } from "./codec.js";
import { rpcEnvName, text, uint } from "./json.js";
import { type MerklePackage, merklePackageFromJsonObject, merklePackageToJsonObject, requireMerklePackage } from "./merkle.js";
import type { ScaffoldInput, ScaffoldKind } from "./scaffoldInput.js";
import type { AuthorityGraph } from "./signed.js";

/*
 * The kind's script re-serializes the input it parsed and refuses any other text (`ProposalJson`), so these
 * tables' key order and writers are a byte-level contract with Solidity.
 */

export const rpcEnv: Codec<string> = { read: (v, at) => rpcEnvName(text(v, at), at), write: (v, at) => rpcEnvName(v, at) };

const ownerKind: Codec<0 | 1> = {
  read(v, at) {
    const kind = uint(v, at);
    if (kind > 1n) throw new Error(`${at}: not 0 or 1`);
    return Number(kind) as 0 | 1;
  },
  write: (v) => v.toString(),
};

export const authorityGraph: Codec<AuthorityGraph> = table({
  nodes: list(table({
    record: table({
      safe: field.checksummed, threshold: field.uint, owners: list(table({ owner: field.checksummed, kind: ownerKind })),
    }),
    position: field.lowerWord,
  })),
});

/** The package's own layout, checked against its tree before it is written. */
const merkle: Codec<MerklePackage> = {
  read: merklePackageFromJsonObject,
  write(pkg) {
    requireMerklePackage(pkg);
    return merklePackageToJsonObject(pkg);
  },
};

export const scaffoldHeader = { chainId: field.uint, safe: field.checksummed, nonce: field.uint, registry: field.checksummed };

export const relayFields = {
  transmitter: field.checksummed, destinationChainId: field.uint, destinationBlock: field.uint, destinationRpcEnv: rpcEnv,
  receiver: field.checksummed, previousHead: field.lowerWord, previousAuthorityHash: field.lowerWord, recipient: field.lowerBytes,
  submission: field.lowerBytes, attributes: list(field.lowerBytes),
};

/** Each kind's fields after the header, in input file order. `scaffoldConfig.ts` reads its configs from these too. */
export const scaffoldKindFields = {
  "signed-send": {
    transmitter: field.checksummed, destinationChainId: field.uint, calls, attributes: list(field.lowerBytes), feeBufferBps: field.uint,
  },
  "register-root": { transmitter: field.checksummed, merkle },
  "signed-bootstrap": {
    transmitter: field.checksummed, destinationChainId: field.uint, setupCalls: calls, attributes: list(field.lowerBytes),
    feeBufferBps: field.uint, authority: authorityGraph,
  },
  "authority-relay": { multicall: optional(field.checksummed), relays: list(table(relayFields)) },
};

const inputCodec = <K extends ScaffoldKind, F extends Fields>(kind: K, fields: F) =>
  table({ kind: constant(kind, "scaffold kind"), ...scaffoldHeader, ...fields });

export const scaffoldInputCodecs: { [K in ScaffoldKind]: Codec<Extract<ScaffoldInput, { kind: K }>> } = {
  "signed-send": inputCodec("signed-send", scaffoldKindFields["signed-send"]),
  "register-root": inputCodec("register-root", scaffoldKindFields["register-root"]),
  "signed-bootstrap": inputCodec("signed-bootstrap", scaffoldKindFields["signed-bootstrap"]),
  "authority-relay": inputCodec("authority-relay", scaffoldKindFields["authority-relay"]),
};
