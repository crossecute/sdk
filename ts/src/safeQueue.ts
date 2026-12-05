import { type Address, type Hex, concatHex, hashMessage, recoverAddress, toHex, zeroAddress } from "viem";
import { type DeliveryBundle, buildDeliveryBundle, parseDeliveryBundle, serializeDeliveryBundle } from "./bundle.js";
import { type AttestedProducer, requireAttestedBundle } from "./forgeAttest.js";
import { address, array, bytesHex, uint, word } from "./json.js";
import {
  type SafeTxEnvelope, parseSafeTxFields, safeTxFieldNames, safeTxHashes, safeTxTypes, serializeSafeTxFields,
} from "./safeTx.js";

export const signedDispatchNotice =
  "Anyone with a bundle that meets the destination quorum can execute it before the source Safe transaction executes. " +
  "Canceling or replacing the source transaction at the same Safe nonce does not revoke that authorization.";

export const authorityUpdateNotice =
  "Anyone with signatures that meet a receiver's quorum can submit this authority update to every receiver that still " +
  "selects its predecessor, before the source Safe transaction executes. Canceling or replacing the source transaction " +
  "at the same Safe nonce does not revoke it, and the signatures do not expire.";

type SafeTxTypedData = {
  domain: { chainId: bigint; verifyingContract: Address };
  types: typeof safeTxTypes;
  primaryType: "SafeTx";
  message: SafeTxEnvelope["tx"];
};

export type SafeQueueSigner = {
  address: Address;
  /**
   * The producer the signer expects and a function that runs Forge Attest and returns its `--json`
   * verdict, or null to sign without a provenance check.
   */
  attest: { producer: AttestedProducer; run: () => Promise<unknown> } | null;
  /** `producer` is the attested producer, or null when `attest` is null. */
  acknowledge: (notice: string, draft: DeliveryBundle, producer: AttestedProducer | null) => boolean | Promise<boolean>;
  signTypedData: (data: SafeTxTypedData) => Promise<Hex>;
};

/** Signs a Safe transaction that is not a delivery bundle, such as an authority update. */
export type SafeTxSigner = {
  address: Address;
  acknowledge: (notice: string, envelope: SafeTxEnvelope) => boolean | Promise<boolean>;
  signTypedData: (data: SafeTxTypedData) => Promise<Hex>;
};

/** A transaction as Safe Queue keys it. */
type Queued = { envelope: SafeTxEnvelope; safeTxHash: Hex };
const queued = (envelope: SafeTxEnvelope): Queued => ({ envelope, safeTxHash: safeTxHashes(envelope).safeTxHash });
const draftQueued = (draft: DeliveryBundle): Queued => ({
  envelope: { chainId: draft.homeChainId, safe: draft.safe, tx: draft.evidence.signedSafeTx.safeTx }, safeTxHash: draft.safeTxHash,
});

function unsignedDraft(input: DeliveryBundle): DeliveryBundle {
  const draft = parseDeliveryBundle(serializeDeliveryBundle(input));
  if (draft.evidence.signedSafeTx.signatures !== "0x") throw new Error("expected an unsigned delivery bundle");
  return draft;
}

function fields(value: unknown, at: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${at}: not an object`);
  }
  return value as Record<string, unknown>;
}

function matchingTransaction(value: unknown, safeTxHash: Hex): Record<string, unknown> {
  const record = fields(value, "queue");
  const message = Object.fromEntries(safeTxFieldNames.map((name) => [name, record[name]]));
  for (const key of ["to", "gasToken", "refundReceiver"]) {
    if (message[key] === null) message[key] = zeroAddress;
  }
  if (typeof message.operation === "number") message.operation = String(message.operation);
  const envelope = {
    chainId: uint(record.chainId, "queue.chainId"),
    safe: address(record.safe, "queue.safe"),
    tx: parseSafeTxFields(message, "queue"),
  };
  if (word(record.safeTxHash, "queue.safeTxHash") !== safeTxHash || safeTxHashes(envelope).safeTxHash !== safeTxHash) {
    throw new Error(`Safe Queue transaction does not match ${safeTxHash}`);
  }
  return record;
}

async function checkedSignature(value: unknown, at: string, digest: Hex, owner: Address): Promise<Hex> {
  const signature = bytesHex(value, at);
  const v = Number.parseInt(signature.slice(-2), 16);
  if (signature.length !== 132 || ![27, 28, 31, 32].includes(v)) {
    throw new Error(`expected a portable EOA signature from ${owner}`);
  }
  // Safe encodes personal_sign by adding four to the recovery byte.
  const recovered = v > 30
    ? await recoverAddress({
      hash: hashMessage({ raw: digest }), signature: concatHex([signature.slice(0, -2) as Hex, toHex(v - 4)]),
    })
    : await recoverAddress({ hash: digest, signature });
  if (recovered !== owner) throw new Error(`signature does not match ${owner} and the Safe transaction`);
  return signature;
}

async function signQueued({ envelope, safeTxHash }: Queued, signTypedData: SafeTxSigner["signTypedData"], owner: Address): Promise<Hex> {
  const signature = await signTypedData({
    domain: { chainId: envelope.chainId, verifyingContract: envelope.safe },
    types: safeTxTypes,
    primaryType: "SafeTx",
    message: { ...envelope.tx },
  });
  return checkedSignature(signature, "signature", safeTxHash, owner);
}

async function sign(draft: DeliveryBundle, signer: SafeQueueSigner, owner: Address): Promise<Hex> {
  const { attest } = signer;
  if (attest !== null && (typeof attest?.run !== "function" || typeof attest.producer !== "object")) {
    throw new Error("signer.attest must name the expected producer and run Forge Attest, or be null");
  }
  const producer = attest && requireAttestedBundle(await attest.run(), draft, attest.producer);
  if (await signer.acknowledge(signedDispatchNotice, structuredClone(draft), producer) !== true) {
    throw new Error("signer acknowledgment is required");
  }
  return signQueued(draftQueued(draft), signer.signTypedData, owner);
}

async function signAuthority(q: Queued, signer: SafeTxSigner, owner: Address): Promise<Hex> {
  if (await signer.acknowledge(authorityUpdateNotice, structuredClone(q.envelope)) !== true) {
    throw new Error("signer acknowledgment is required");
  }
  return signQueued(q, signer.signTypedData, owner);
}

type Confirmation = { signature: unknown; at: string };

/** Signatures are read only when used, so a malformed one from an owner not asked for is not refused. */
function confirmations(value: unknown, at: string): Map<Address, Confirmation> {
  const out = new Map<Address, Confirmation>();
  array(value, at, (item, at) => {
    const row = fields(item, at);
    const owner = address(row.owner, `${at}.owner`);
    if (out.has(owner)) throw new Error(`duplicate confirmation for ${owner}`);
    out.set(owner, { signature: row.signature, at: `${at}.signature` });
  });
  return out;
}

/**
 * Proposes and confirms off-chain through Safe Queue. Each signing call requires its own acknowledgment, after
 * checking the signer's attestation for a delivery bundle.
 */
export class SafeQueue {
  private readonly url: URL;
  private readonly apiKey?: string;

  constructor({ apiKey, baseUrl = "https://api.safe.global/queue" }: { apiKey?: string; baseUrl?: string } = {}) {
    this.url = new URL(`${baseUrl.replace(/\/$/, "")}/api/v1/multisig-transactions`);
    this.apiKey = apiKey;
  }

  private async request(path: string, body?: object): Promise<unknown> {
    const response = await fetch(`${this.url}${path}`, {
      method: body ? "POST" : "GET",
      redirect: "error",
      headers: {
        accept: "application/json",
        ...(body && { "content-type": "application/json" }),
        ...(this.apiKey && { authorization: `Bearer ${this.apiKey}` }),
      },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Safe Queue ${body ? "POST" : "GET"} returned HTTP ${response.status}`);
    return response.json();
  }

  private async getTransaction({ safeTxHash }: Queued): Promise<Record<string, unknown>> {
    return matchingTransaction(await this.request(`/${safeTxHash}`), safeTxHash);
  }

  private async publish(q: Queued, owner: Address, sign: () => Promise<Hex>): Promise<Hex> {
    const { envelope: { chainId, safe, tx }, safeTxHash } = q;
    const signature = await sign();
    const result = matchingTransaction(await this.request("", {
      ...serializeSafeTxFields(tx), operation: tx.operation, safe, chainId: chainId.toString(),
      signatures: [signature], originName: "Crossecute",
    }), safeTxHash);
    const recorded = confirmations(result.confirmations, "queue.confirmations").get(owner);
    if (recorded === undefined || bytesHex(recorded.signature, recorded.at) !== signature) {
      throw new Error("Safe Queue did not record the proposal signature as an owner confirmation");
    }
    return safeTxHash;
  }

  private async addConfirmation(q: Queued, owner: Address, sign: () => Promise<Hex>): Promise<Hex> {
    const transaction = await this.getTransaction(q);
    if (transaction.txHash !== null) throw new Error("Safe Queue transaction has already executed");
    if (confirmations(transaction.confirmations ?? [], "queue.confirmations").has(owner)) throw new Error(`${owner} has already confirmed`);
    const signature = await sign();
    // The signatures endpoint returns the confirmation list itself, so its rows are at queue[i].
    const returned = confirmations(await this.request(`/${q.safeTxHash}/signatures`, { signatures: [signature] }), "queue").get(owner);
    if (returned === undefined || bytesHex(returned.signature, returned.at) !== signature) {
      throw new Error("Safe Queue returned a different confirmation signature");
    }
    return q.safeTxHash;
  }

  /** The named owners' confirmations, each checked against its owner, packed in ascending owner order. */
  private async packedSignatures(q: Queued, owners: readonly Address[]): Promise<Hex> {
    const sorted = owners.map((owner) => address(owner, "owner"))
      .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    if (!sorted.length || new Set(sorted).size !== sorted.length) {
      throw new Error("provide a non-empty set of distinct quorum owners");
    }
    const available = confirmations((await this.getTransaction(q)).confirmations ?? [], "queue.confirmations");
    const signatures = await Promise.all(sorted.map((owner) => {
      const confirmation = available.get(owner);
      if (confirmation === undefined) throw new Error(`missing confirmation for ${owner}`);
      return checkedSignature(confirmation.signature, confirmation.at, q.safeTxHash, owner);
    }));
    return concatHex(signatures);
  }

  async propose(input: DeliveryBundle, signer: SafeQueueSigner): Promise<Hex> {
    const draft = unsignedDraft(input);
    const owner = address(signer.address, "signer.address");
    return this.publish(draftQueued(draft), owner, () => sign(draft, signer, owner));
  }

  async confirm(input: DeliveryBundle, signer: SafeQueueSigner): Promise<Hex> {
    const draft = unsignedDraft(input);
    const owner = address(signer.address, "signer.address");
    return this.addConfirmation(draftQueued(draft), owner, () => sign(draft, signer, owner));
  }

  /** Exports the selected EOA confirmations. Choose owners forming a quorum on the target receiver. */
  async exportBundle(input: DeliveryBundle, owners: readonly Address[]): Promise<DeliveryBundle> {
    const draft = unsignedDraft(input);
    const q = draftQueued(draft);
    return buildDeliveryBundle({
      envelope: q.envelope,
      signatures: await this.packedSignatures(q, owners),
      merkle: draft.merkle,
      nestedApprovals: draft.evidence.nestedApprovals,
    });
  }

  /** Proposes an authority update's Safe transaction after the signer acknowledges `authorityUpdateNotice`. */
  async proposeAuthority(envelope: SafeTxEnvelope, signer: SafeTxSigner): Promise<Hex> {
    const owner = address(signer.address, "signer.address");
    const q = queued(envelope);
    return this.publish(q, owner, () => signAuthority(q, signer, owner));
  }

  /** Confirms a proposed authority update, refusing unless the queued transaction is `envelope`. */
  async confirmAuthority(envelope: SafeTxEnvelope, signer: SafeTxSigner): Promise<Hex> {
    const owner = address(signer.address, "signer.address");
    const q = queued(envelope);
    return this.addConfirmation(q, owner, () => signAuthority(q, signer, owner));
  }

  /** The owners with a confirmation of `envelope`, in the order Safe Queue lists them. */
  async confirmedOwners(envelope: SafeTxEnvelope): Promise<Address[]> {
    return [...confirmations((await this.getTransaction(queued(envelope))).confirmations ?? [], "queue.confirmations").keys()];
  }

  /** The named owners' EOA confirmations of `envelope`, packed as a Safe signature blob. */
  async exportSignatures(envelope: SafeTxEnvelope, owners: readonly Address[]): Promise<Hex> {
    return this.packedSignatures(queued(envelope), owners);
  }
}
