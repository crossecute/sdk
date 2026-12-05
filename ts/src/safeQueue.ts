import { type Address, type Hex, concatHex, hashMessage, recoverAddress, toHex, zeroAddress } from "viem";
import { type DeliveryBundle, buildDeliveryBundle, parseDeliveryBundle, serializeDeliveryBundle } from "./bundle.js";
import { type AttestedProducer, requireAttestedBundle } from "./forgeAttest.js";
import { address, array, bytesHex, uint, word } from "./json.js";
import {
  parseSafeTxFields, safeTxFieldNames, safeTxHashes, safeTxTypes, serializeSafeTxFields,
} from "./safeTx.js";

export const signedDispatchNotice =
  "Anyone with a bundle that meets the destination quorum can execute it before the source Safe transaction executes. " +
  "Canceling or replacing the source transaction at the same Safe nonce does not revoke that authorization.";

type SignedDispatchTypedData = {
  domain: { chainId: bigint; verifyingContract: Address };
  types: typeof safeTxTypes;
  primaryType: "SafeTx";
  message: DeliveryBundle["evidence"]["signedSafeTx"]["safeTx"];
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
  signTypedData: (data: SignedDispatchTypedData) => Promise<Hex>;
};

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

function matchingTransaction(value: unknown, draft: DeliveryBundle): Record<string, unknown> {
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
  if (word(record.safeTxHash, "queue.safeTxHash") !== draft.safeTxHash ||
      safeTxHashes(envelope).safeTxHash !== draft.safeTxHash) {
    throw new Error("Safe Queue transaction does not match the unsigned bundle");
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

async function sign(draft: DeliveryBundle, signer: SafeQueueSigner, owner: Address): Promise<Hex> {
  const { attest } = signer;
  if (attest !== null && (typeof attest?.run !== "function" || typeof attest.producer !== "object")) {
    throw new Error("signer.attest must name the expected producer and run Forge Attest, or be null");
  }
  const producer = attest && requireAttestedBundle(await attest.run(), draft, attest.producer);
  if (await signer.acknowledge(signedDispatchNotice, structuredClone(draft), producer) !== true) {
    throw new Error("signer acknowledgment is required");
  }
  const signature = await signer.signTypedData({
    domain: { chainId: draft.homeChainId, verifyingContract: draft.safe },
    types: safeTxTypes,
    primaryType: "SafeTx",
    message: { ...draft.evidence.signedSafeTx.safeTx },
  });
  return checkedSignature(signature, "signature", draft.safeTxHash, owner);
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
 * Proposes and confirms off-chain through Safe Queue. Each signing call checks the signer's attestation,
 * then requires its own acknowledgment.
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

  private async getTransaction(draft: DeliveryBundle): Promise<Record<string, unknown>> {
    return matchingTransaction(await this.request(`/${draft.safeTxHash}`), draft);
  }

  async propose(input: DeliveryBundle, signer: SafeQueueSigner): Promise<Hex> {
    const draft = unsignedDraft(input);
    const owner = address(signer.address, "signer.address");
    const signature = await sign(draft, signer, owner);
    const result = matchingTransaction(await this.request("", {
      ...serializeSafeTxFields(draft.evidence.signedSafeTx.safeTx),
      operation: draft.evidence.signedSafeTx.safeTx.operation,
      safe: draft.safe,
      chainId: draft.homeChainId.toString(),
      signatures: [signature],
      originName: "Crossecute",
    }), draft);
    const recorded = confirmations(result.confirmations, "queue.confirmations").get(owner);
    if (recorded === undefined || bytesHex(recorded.signature, recorded.at) !== signature) {
      throw new Error("Safe Queue did not record the proposal signature as an owner confirmation");
    }
    return draft.safeTxHash;
  }

  async confirm(input: DeliveryBundle, signer: SafeQueueSigner): Promise<Hex> {
    const draft = unsignedDraft(input);
    const owner = address(signer.address, "signer.address");
    const transaction = await this.getTransaction(draft);
    if (transaction.txHash !== null) throw new Error("Safe Queue transaction has already executed");
    if (confirmations(transaction.confirmations ?? [], "queue.confirmations").has(owner)) throw new Error(`${owner} has already confirmed`);
    const signature = await sign(draft, signer, owner);
    // The signatures endpoint returns the confirmation list itself, so its rows are at queue[i].
    const returned = confirmations(await this.request(`/${draft.safeTxHash}/signatures`, { signatures: [signature] }), "queue").get(owner);
    if (returned === undefined || bytesHex(returned.signature, returned.at) !== signature) {
      throw new Error("Safe Queue returned a different confirmation signature");
    }
    return draft.safeTxHash;
  }

  /** Exports the selected EOA confirmations. Choose owners forming a quorum on the target receiver. */
  async exportBundle(input: DeliveryBundle, owners: readonly Address[]): Promise<DeliveryBundle> {
    const draft = unsignedDraft(input);
    const sorted = owners.map((owner) => address(owner, "owner"))
      .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    if (!sorted.length || new Set(sorted).size !== sorted.length) {
      throw new Error("provide a non-empty set of distinct destination quorum owners");
    }
    const transaction = await this.getTransaction(draft);
    const available = confirmations(transaction.confirmations ?? [], "queue.confirmations");
    const signatures = await Promise.all(sorted.map((owner) => {
      const confirmation = available.get(owner);
      if (confirmation === undefined) throw new Error(`missing confirmation for ${owner}`);
      return checkedSignature(confirmation.signature, confirmation.at, draft.safeTxHash, owner);
    }));
    return buildDeliveryBundle({
      envelope: { safe: draft.safe, chainId: draft.homeChainId, tx: draft.evidence.signedSafeTx.safeTx },
      signatures: concatHex(signatures),
      merkle: draft.merkle,
      nestedApprovals: draft.evidence.nestedApprovals,
    });
  }
}
