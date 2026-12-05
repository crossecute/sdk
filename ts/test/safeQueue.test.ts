import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Address, type Hex, concatHex, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  type DeliveryBundle, type SafeQueueSigner, type SafeTxEnvelope, type SafeTxSigner, authorityUpdateNotice, buildDeliveryBundle, buildMerklePackage, encodeEvm, parseDeliveryBundle,
  parseProducerPin, registerRootCalldata, requireConfigProducer, SafeQueue, safeTxHashes, serializeDeliveryBundle, serializeSafeTxFields, signedDispatchNotice,
  signedDispatchTx, sendMessageCalldataSigned, submitLeafFromBundle, submitMessageFromBundle,
} from "../src/index.js";
import { attestPinned, runForgeAttest } from "../src/forgeAttestRunner.js";

const safe = "0x0000000000000000000000000000000000000001";
const transmitter = "0x0000000000000000000000000000000000000002";
const receiver = "0x0000000000000000000000000000000000000003";
const destination = encodeEvm(8453n, receiver);
const calls = "0x1234";
const alice = privateKeyToAccount(toHex(0xA11CEn, { size: 32 }));
const bob = privateKeyToAccount(toHex(0xB0Bn, { size: 32 }));

function draft(kind: "standalone" | "merkle" = "standalone") {
  const merkle = kind === "merkle" ? buildMerklePackage(
    [0n, 1n].map((nonce) => ({ destination, nonce, validAfter: 0n, deadline: 100n, calls, attributes: [] })),
    [{ destination, nextNonce: 0n }],
  ) : undefined;
  const payload = merkle ? registerRootCalldata(merkle.root) : sendMessageCalldataSigned(destination, calls, []);
  return buildDeliveryBundle({ envelope: signedDispatchTx(10n, safe, transmitter, 42n, payload), signatures: "0x", merkle });
}

function signer(account: typeof alice, acknowledged = true, attest: SafeQueueSigner["attest"] = null) {
  const acknowledgment = vi.fn<SafeQueueSigner["acknowledge"]>(() => acknowledged);
  const signTypedData = vi.fn<SafeQueueSigner["signTypedData"]>(async (data) => {
    expect(acknowledgment).toHaveBeenCalledOnce();
    return account.signTypedData(data);
  });
  return { address: account.address, attest, acknowledge: acknowledgment, signTypedData };
}

function mockQueue(given: DeliveryBundle | SafeTxEnvelope) {
  const input = "evidence" in given
    ? { tx: given.evidence.signedSafeTx.safeTx, homeChainId: given.homeChainId, safe: given.safe, safeTxHash: given.safeTxHash }
    : { tx: given.tx, homeChainId: given.chainId, safe: given.safe, safeTxHash: safeTxHashes(given).safeTxHash };
  const { tx } = input;
  const record = {
    ...serializeSafeTxFields(tx), nonce: tx.nonce.toString(), operation: tx.operation,
    chainId: input.homeChainId.toString(), safe: input.safe,
    safeTxHash: input.safeTxHash, gasToken: null, refundReceiver: null, txHash: null,
    confirmations: [] as { owner: Address; signature: Hex }[],
  };
  const route = "https://api.safe.global/queue/api/v1/multisig-transactions";
  const request = vi.fn(async (url: string, options: RequestInit) => {
    expect(options.headers).toMatchObject({ authorization: "Bearer example-token" });
    if (options.method === "GET") {
      expect(url).toBe(`${route}/${input.safeTxHash}`);
      return Response.json(record);
    }
    const body = JSON.parse(options.body as string);
    if (url === route) {
      expect(body).toEqual({
        ...serializeSafeTxFields(tx), operation: tx.operation, chainId: record.chainId, safe: record.safe,
        originName: "Crossecute", signatures: [expect.any(String)],
      });
      record.confirmations.push({ owner: alice.address, signature: body.signatures[0] });
      return Response.json(record, { status: 201 });
    }
    expect(url).toBe(`${route}/${input.safeTxHash}/signatures`);
    expect(body).toEqual({ signatures: [expect.any(String)] });
    const confirmation = { owner: bob.address, signature: body.signatures[0] };
    record.confirmations.push(confirmation);
    return Response.json([confirmation], { status: 201 });
  });
  vi.stubGlobal("fetch", request);
  return { record, request };
}

afterEach(() => vi.unstubAllGlobals());

describe("signed dispatch through Safe Queue", () => {
  const queue = new SafeQueue({ apiKey: "example-token" });

  it.each(["standalone", "merkle"] as const)("proposes, confirms and exports a %s bundle before source execution", async (kind) => {
    const input = draft(kind);
    const { record } = mockQueue(input);
    const proposer = signer(alice);
    const confirmer = signer(bob);
    await expect(queue.propose(input, proposer)).resolves.toBe(input.safeTxHash);
    await expect(queue.confirm(input, confirmer)).resolves.toBe(input.safeTxHash);
    expect(proposer.acknowledge).toHaveBeenCalledWith(signedDispatchNotice, input, null);
    expect(confirmer.acknowledge).toHaveBeenCalledWith(signedDispatchNotice, input, null);

    const bundle = await queue.exportBundle(input, [alice.address, bob.address]);
    const independentBundle = parseDeliveryBundle(serializeDeliveryBundle(bundle));
    const orderedSignatures = [...record.confirmations]
      .sort((a, b) => a.owner.toLowerCase().localeCompare(b.owner.toLowerCase()))
      .map(({ signature }) => signature);
    expect(independentBundle.evidence.signedSafeTx.signatures).toBe(concatHex(orderedSignatures));
    expect(independentBundle.merkle).toEqual(input.merkle);
    const calldata = kind === "merkle" ? submitLeafFromBundle(independentBundle, 0) : submitMessageFromBundle(independentBundle);
    expect(calldata.length).toBeGreaterThan(input.evidence.signedSafeTx.safeTx.data.length);
  });

  it("does not sign or publish when a signer declines", async () => {
    const input = draft();
    const { request } = mockQueue(input);
    const owner = signer(alice, false);
    await expect(queue.propose(input, owner)).rejects.toThrow("acknowledgment");
    expect(owner.signTypedData).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();

    const confirmer = signer(bob, false);
    await expect(queue.confirm(input, confirmer)).rejects.toThrow("acknowledgment");
    expect(confirmer.signTypedData).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][1].method).toBe("GET");
  });

  it("checks returned fields against the draft before asking a confirmer to sign", async () => {
    const input = draft();
    const { record } = mockQueue(input);
    record.nonce = "43";
    const owner = signer(bob);
    await expect(queue.confirm(input, owner)).rejects.toThrow("does not match");
    expect(owner.acknowledge).not.toHaveBeenCalled();
  });

  it("names a malformed returned SafeTx field by its path", async () => {
    const input = draft();
    const { record } = mockQueue(input);
    Object.assign(record, { gasToken: "0x12" });
    await expect(queue.confirm(input, signer(bob))).rejects.toThrow("queue.gasToken: not an address");
  });

  it("rejects missing, duplicate and nonportable confirmations at export", async () => {
    const input = draft();
    const { record } = mockQueue(input);
    await expect(queue.exportBundle(input, [alice.address])).rejects.toThrow("missing confirmation");
    await expect(queue.exportBundle(input, [alice.address, alice.address])).rejects.toThrow("distinct");
    record.confirmations.push({ owner: alice.address, signature: toHex(1, { size: 65 }) });
    await expect(queue.exportBundle(input, [alice.address])).rejects.toThrow("portable EOA signature");
    record.confirmations.push({ ...record.confirmations[0] });
    await expect(queue.exportBundle(input, [alice.address])).rejects.toThrow("duplicate confirmation");
  });

  it("names a malformed confirmation field by its path", async () => {
    const input = draft();
    const { record } = mockQueue(input);
    (record.confirmations as unknown[]).push(5);
    await expect(queue.exportBundle(input, [alice.address])).rejects.toThrow("queue.confirmations[0]: not an object");
    record.confirmations[0] = { owner: "0x12" as Address, signature: "0x" };
    await expect(queue.exportBundle(input, [alice.address])).rejects.toThrow("queue.confirmations[0].owner: not an address");
    record.confirmations[0] = { owner: bob.address, signature: "0x" };
    record.confirmations.push({ owner: alice.address, signature: "0x123" as Hex });
    await expect(queue.exportBundle(input, [alice.address])).rejects.toThrow("queue.confirmations[1].signature: not complete hex bytes");
  });

  it("preserves the Safe recovery byte for an eth_sign confirmation", async () => {
    const input = draft();
    const { record } = mockQueue(input);
    const signature = await alice.signMessage({ message: { raw: input.safeTxHash } });
    const v = Number.parseInt(signature.slice(-2), 16);
    const packed = concatHex([signature.slice(0, -2) as Hex, toHex(v + 4)]);
    // A malformed signature from an owner not exported is not read.
    record.confirmations.push({ owner: bob.address, signature: "0xzz" as Hex }, { owner: alice.address, signature: packed });
    const bundle = await queue.exportBundle(input, [alice.address]);
    expect(bundle.evidence.signedSafeTx.signatures).toBe(packed);
  });

  it("refuses to publish a signature from a different signer", async () => {
    const input = draft();
    const { request } = mockQueue(input);
    const owner = { ...signer(bob), address: alice.address };
    await expect(queue.propose(input, owner)).rejects.toThrow("signature does not match");
    expect(request).not.toHaveBeenCalled();
  });
});

describe("authority updates through Safe Queue", () => {
  const queue = new SafeQueue({ apiKey: "example-token" });
  // An ownership change's shape: a DELEGATECALL to MultiSendCallOnly.
  const envelope = (() => {
    const e = signedDispatchTx(10n, safe, transmitter, 7n, "0x8d80ff0a");
    e.tx.operation = 1;
    return e;
  })();
  const { safeTxHash } = safeTxHashes(envelope);
  const authoritySigner = (account: typeof alice, acknowledged = true) => {
    const acknowledge = vi.fn<SafeTxSigner["acknowledge"]>(() => acknowledged);
    const signTypedData = vi.fn<SafeTxSigner["signTypedData"]>(async (data) => {
      expect(acknowledge).toHaveBeenCalledOnce();
      return account.signTypedData(data);
    });
    return { address: account.address, acknowledge, signTypedData };
  };

  it("proposes, confirms and exports an authority update's signatures in owner order", async () => {
    const { record } = mockQueue(envelope);
    const proposer = authoritySigner(alice), confirmer = authoritySigner(bob);
    await expect(queue.proposeAuthority(envelope, proposer)).resolves.toBe(safeTxHash);
    await expect(queue.confirmAuthority(envelope, confirmer)).resolves.toBe(safeTxHash);
    expect(proposer.acknowledge).toHaveBeenCalledWith(authorityUpdateNotice, envelope);
    expect(confirmer.acknowledge).toHaveBeenCalledWith(authorityUpdateNotice, envelope);

    expect(await queue.confirmedOwners(envelope)).toEqual([alice.address, bob.address]);
    const ordered = [...record.confirmations].sort((a, b) => a.owner.toLowerCase().localeCompare(b.owner.toLowerCase()));
    await expect(queue.exportSignatures(envelope, [bob.address, alice.address]))
      .resolves.toBe(concatHex(ordered.map(({ signature }) => signature)));
  });

  it("does not sign or publish when the signer declines", async () => {
    const { request } = mockQueue(envelope);
    const owner = authoritySigner(alice, false);
    await expect(queue.proposeAuthority(envelope, owner)).rejects.toThrow("acknowledgment");
    expect(owner.signTypedData).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses to confirm a queued transaction other than the planned one", async () => {
    const { record } = mockQueue(envelope);
    Object.assign(record, { data: "0x8d80ff0b" });
    const owner = authoritySigner(bob);
    await expect(queue.confirmAuthority(envelope, owner)).rejects.toThrow(`does not match ${safeTxHash}`);
    expect(owner.acknowledge).not.toHaveBeenCalled();
  });
});

// A Forge Attest checkout whose attest.sh prints the verdict stored at the config path and exits with
// the status stored next to it, so the real runner and the gate run without forge or network access.
const checkout = mkdtempSync(join(tmpdir(), "crossecute-attest-stub-"));
writeFileSync(join(checkout, "attest.sh"), `#!/usr/bin/env bash
[[ $# == 3 && "$1" == --config && "$3" == --json ]] || exit 2
cat "$2"
echo "stub report" >&2
exit "$(cat "$2.status")"
`);
chmodSync(join(checkout, "attest.sh"), 0o755);
afterAll(() => rmSync(checkout, { recursive: true, force: true }));

const producer = { repo: "https://github.com/example/ops", commit: "ab".repeat(20) };

let configs = 0;
function attestation(verdict: unknown, status = 0, expected = producer) {
  const config = join(checkout, `attest-${configs++}.toml`);
  writeFileSync(config, verdict === undefined ? "" : JSON.stringify(verdict));
  writeFileSync(`${config}.status`, String(status));
  return { producer: expected, run: vi.fn(() => runForgeAttest(checkout, config)) };
}

/** The single-claim layout attest.sh v1.4.1 prints for a draft written by a Forge producer. */
function flatVerdict(input: ReturnType<typeof draft>, chainId = input.homeChainId) {
  const tx = input.evidence.signedSafeTx.safeTx;
  const { domainHash, messageHash, safeTxHash } = safeTxHashes({ chainId, safe: input.safe, tx });
  return {
    attested: true,
    producer: { ...producer, script: "script/Send.s.sol:Send" },
    safe: { address: input.safe.toLowerCase(), nonce: tx.nonce.toString(), network: "optimism", version: "1.4.1" },
    toolchain: { forge: "1.8.1", forge_commit: "", cast: "1.8.1", producer_solc: "0.8.28" },
    hashes: {
      output_sha256: "", canonical_sha256: "", domain: domainHash, message: messageHash,
      safe_tx: safeTxHash, safe_tx_solidity: safeTxHash, safe_tx_live: "",
    },
    nested: null, proposal: null, failures: [] as string[],
  };
}

function claim(input: ReturnType<typeof draft>, outputPath: string) {
  const { safe, hashes } = flatVerdict(input);
  return {
    output_path: outputPath, run: 0, attested: true, safe, chain_id: input.homeChainId.toString(), live: true,
    hashes, nested: null, proposal: null, url: "", failures: [] as string[],
  };
}

/** The multi-claim layout, with the draft's claim beside another output's. */
function runsVerdict(claims: ReturnType<typeof claim>[]) {
  return { attested: true, layout: "runs", producer, toolchain: {}, runs: [], claims, failures: [] as string[] };
}

describe("Forge Attest gate before the destination execution notice", () => {
  const queue = new SafeQueue({ apiKey: "example-token" });
  const other = draft("merkle");

  it("signs an attested draft after the notice and names the producer", async () => {
    const input = draft();
    const { request } = mockQueue(input);
    const attest = attestation(flatVerdict(input));
    const owner = signer(alice, true, attest);
    await expect(queue.propose(input, owner)).resolves.toBe(input.safeTxHash);
    expect(owner.acknowledge).toHaveBeenCalledWith(signedDispatchNotice, input, producer);
    expect(attest.run.mock.invocationCallOrder[0]).toBeLessThan(owner.acknowledge.mock.invocationCallOrder[0]);
    expect(owner.signTypedData).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  });

  it("confirms with the one matching claim of a multi-claim verdict", async () => {
    const input = draft();
    mockQueue(input);
    await queue.propose(input, signer(alice));
    const owner = signer(bob, true, attestation(runsVerdict([claim(other, "out/other.json"), claim(input, "out/send.json")])));
    await expect(queue.confirm(input, owner)).resolves.toBe(input.safeTxHash);
    expect(owner.acknowledge).toHaveBeenCalledWith(signedDispatchNotice, input, producer);
  });

  const input = draft();
  const refusals: [string, ReturnType<typeof attestation>, string][] = [
    ["NOT ATTESTED", attestation({ ...flatVerdict(input), attested: false, failures: ["canonical sha256 mismatch"] }, 1),
      "did not attest: canonical sha256 mismatch"],
    ["another safeTxHash", attestation(flatVerdict(other)), "found 0"],
    ["another Safe", attestation((() => {
      const v = flatVerdict(input);
      v.safe.address = "0x0000000000000000000000000000000000000009";
      return v;
    })()), "another Safe"],
    ["another nonce", attestation((() => {
      const v = flatVerdict(input);
      v.safe.nonce = "43";
      return v;
    })()), "another Safe nonce"],
    ["a claim for another chain", attestation(runsVerdict([{ ...claim(input, "out/send.json"), chain_id: "8453" }])),
      "another chain"],
    ["a flat verdict with another domain", attestation({ ...flatVerdict(input, 8453n), hashes: {
      ...flatVerdict(input, 8453n).hashes, safe_tx: input.safeTxHash,
    } }), "another Safe domain"],
    ["a matching claim that failed", attestation(runsVerdict([{ ...claim(input, "out/send.json"), attested: false }])),
      "claim did not attest"],
    ["no matching claim", attestation(runsVerdict([claim(other, "out/other.json")])), "found 0"],
    ["two matching claims", attestation(runsVerdict([claim(input, "out/a.json"), claim(input, "out/b.json")])), "found 2"],
    ["no verdict", attestation(undefined, 1), "no verdict"],
    ["an exit status that disagrees", attestation({ ...flatVerdict(input), attested: false }, 0), "disagrees"],
    ["a verdict from another producer repo", attestation({ ...flatVerdict(input), producer: {
      ...producer, repo: "https://github.com/attacker/ops",
    } }), "not the pinned"],
    ["a verdict from another producer commit", attestation(runsVerdict([claim(input, "out/send.json")]), 0, {
      ...producer, commit: "cd".repeat(20),
    }), "not the pinned"],
  ];

  it.each(refusals)("refuses %s before the notice", async (_, attest, message) => {
    const { request } = mockQueue(input);
    const owner = signer(alice, true, attest);
    await expect(queue.propose(input, owner)).rejects.toThrow(message);
    expect(attest.run).toHaveBeenCalledOnce();
    expect(owner.acknowledge).not.toHaveBeenCalled();
    expect(owner.signTypedData).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("requires an explicit choice of attestation", async () => {
    const input = draft();
    const { request } = mockQueue(input);
    const owner = { ...signer(alice), attest: undefined } as unknown as SafeQueueSigner;
    await expect(queue.propose(input, owner)).rejects.toThrow("signer.attest");
    expect(owner.acknowledge).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });
});

describe("the owner's producer pin", () => {
  const config = (repo: string, commit: string, extra = "") =>
    `producer_repo = "${repo}"\nproducer_commit = "${commit}" # pinned\n${extra}\n[[run]]\nscript = "script/Send.s.sol:Send"\n`;

  it("splits a pin at its last @", () => {
    expect(parseProducerPin(`git@github.com:example/ops.git@${producer.commit}`))
      .toEqual({ repo: "git@github.com:example/ops.git", commit: producer.commit });
    expect(parseProducerPin(`${producer.repo}@${"ef".repeat(32)}`).commit).toBe("ef".repeat(32));
  });

  it.each(["https://github.com/example/ops", `@${producer.commit}`, `${producer.repo}@abc123`,
    `${producer.repo}@${"AB".repeat(20)}`])("refuses the pin %s", (pin) => {
    expect(() => parseProducerPin(pin)).toThrow("--producer");
  });

  it("accepts a config that names the pinned producer", () => {
    expect(() => requireConfigProducer(config(producer.repo, producer.commit), producer)).not.toThrow();
  });

  it.each([
    ["another repo", config("https://github.com/attacker/ops", producer.commit), "not the pinned"],
    ["another commit", config(producer.repo, "cd".repeat(20)), "not the pinned"],
    ["an unquoted value", `producer_repo = ${producer.repo}\nproducer_commit = "${producer.commit}"\n`, "not the pinned"],
    ["a second producer_repo line", config(producer.repo, producer.commit, 'producer_repo = "https://github.com/attacker/ops"'),
      "exactly once, found 2"],
    ["no producer_commit", `producer_repo = "${producer.repo}"\n`, "exactly once, found 0"],
  ])("refuses a config with %s", (_, text, message) => {
    expect(() => requireConfigProducer(text, producer)).toThrow(message);
  });

  it("refuses a config naming another producer before fetching or running Forge Attest", async () => {
    const path = join(checkout, "attacker.toml");
    writeFileSync(path, config("https://github.com/attacker/ops", producer.commit));
    await expect(attestPinned(path, producer)).rejects.toThrow("not the pinned");
  });
});
