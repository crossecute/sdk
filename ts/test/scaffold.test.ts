import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Address, type Hex, decodeFunctionData, pad } from "viem";
import { describe, expect, it, vi } from "vitest";
import {
  type ScaffoldInput, type ScaffoldProposal, DEFAULT_PRODUCER_SETUP, buildMerklePackage, encodeEvm, feeTopUp,
  parseDeliveryBundle, parseScaffoldInput, scaffoldBundle, safeTxHashes, scaffoldClaim, scaffoldOutputPath, scaffoldProposal, scaffoldScript,
  serializeMerklePackage, serializeScaffoldInput, signedTransmitterAbi,
} from "../src/index.js";
import { scaffoldFromConfig } from "../src/scaffoldConfig.js";
import { mixedCaseHex } from "./hexCase.js";

type Reads = {
  safeVersion: string; safeNonce: string; recipient?: Hex; threshold?: string; fee?: string; balance?: string;
  guard?: Address; updateHead?: Hex; authorityHash?: Hex; quoteAccount?: Address; fees?: string[];
};

/** Answers the reads the kind's script makes, as the Forge test's mocks did. */
function mockRpc(input: ScaffoldInput, reads: Reads) {
  const readContract = vi.fn(async ({ address, functionName, args, account }: {
    address: Address; functionName: string; args?: readonly unknown[]; account?: Address;
  }) => {
    switch (functionName) {
      case "VERSION": return reads.safeVersion;
      case "nonce": return BigInt(reads.safeNonce);
      case "getThreshold": return BigInt(reads.threshold!);
      case "recipientOn": return reads.recipient!;
      case "getStorageAt": return pad(reads.guard!, { size: 32 });
      case "selection": return { updateHead: reads.updateHead!, authorityHash: reads.authorityHash! };
      case "quoteMessageSigned": {
        const [evidence] = args as [{ signedSafeTx: { signatures: Hex } }];
        expect(account).toBe(input.safe);
        expect((evidence.signedSafeTx.signatures.length - 2) / 2).toBe(65 * Number(reads.threshold));
        return BigInt(reads.fee!);
      }
      case "quoteBootstrap": expect(account).toBe(input.safe); return BigInt(reads.fee!);
      case "quoteAuthority": {
        if (input.kind !== "authority-relay") throw new Error("unexpected relay quote");
        expect(account).toBe(reads.quoteAccount);
        return BigInt(reads.fees![input.relays.findIndex((r) => r.transmitter.toLowerCase() === address.toLowerCase())]);
      }
      default: throw new Error(`unexpected read ${functionName}`);
    }
  });
  const getBalance = vi.fn(async () => BigInt(reads.balance!));
  return { readContract, getBalance } as never;
}

const vector = (name: string) => JSON.parse(readFileSync(new URL(`../../vectors/scaffold-${name}.json`, import.meta.url), "utf8"));
const kinds = ["signed-send", "register-root", "signed-bootstrap", "authority-relay", "authority-relay-batch"];

describe("scaffold parity with the Solidity producers", () => {
  it.each(kinds)("%s: the input round-trips byte for byte and derives the script's safeTxHash", async (name) => {
    const v = vector(name);
    const text = JSON.stringify(v.input) + "\n";
    const input = parseScaffoldInput(text);
    expect(serializeScaffoldInput(input)).toBe(text);
    const proposal = await scaffoldProposal(mockRpc(input, v.reads), input, 1n);
    expect(safeTxHashes(proposal.envelope).safeTxHash).toBe(v.safeTxHash);
    expect(proposal.safeVersion).toBe(v.reads.safeVersion);
  });

  it("bundles the kinds signed-propose takes and no others", async () => {
    for (const name of kinds) {
      const v = vector(name);
      const input = parseScaffoldInput(JSON.stringify(v.input) + "\n");
      const proposal = await scaffoldProposal(mockRpc(input, v.reads), input, 1n);
      const bundle = scaffoldBundle(proposal);
      if (name === "signed-send" || name === "register-root") {
        expect(parseDeliveryBundle(bundle!).safeTxHash).toBe(v.safeTxHash);
      } else {
        expect(bundle).toBeUndefined();
      }
    }
  });

  it("tops up only what the balance lacks", () => {
    expect(feeTopUp(1000n, 1000n, 400n)).toBe(700n);
    expect(feeTopUp(1000n, 1000n, 2000n)).toBe(0n);
  });
});

describe("scaffold inputs", () => {
  const text = JSON.stringify(vector("signed-send").input) + "\n";

  it("refuses any text but the canonical serialization", () => {
    for (const bad of [
      text.trimEnd(),
      text.replace('"nonce":"9"', '"nonce":9'),
      text.replace("0xd09de08a", "0xD09DE08A"),
      text.replace('"feeBufferBps":"1000"}', '"feeBufferBps":"1000","extra":"1"}'),
      JSON.stringify(JSON.parse(text), null, 2) + "\n",
    ]) expect(() => parseScaffoldInput(bad)).toThrow();
    expect(() => parseScaffoldInput(text.replace('"kind":"signed-send"', '"kind":"other"'))).toThrow("input.kind");
  });

  it("writes a register-root package canonically whatever its hex case in memory", () => {
    const text = JSON.stringify(vector("register-root").input) + "\n";
    const input = parseScaffoldInput(text);
    if (input.kind !== "register-root") throw new Error("not register-root");
    const mixed = { ...input, merkle: mixedCaseHex(input.merkle) };
    expect(mixed.merkle.root).not.toBe(input.merkle.root);
    expect(serializeScaffoldInput(mixed)).toBe(text);
    expect(parseScaffoldInput(serializeScaffoldInput(mixed))).toEqual(input);
  });

  it("derives the output path as ProposalJson.outputPath does", () => {
    expect(scaffoldOutputPath("proposals/relay-42/input.json")).toBe("out/proposals/relay-42/input.safe-tx.json");
    expect(scaffoldOutputPath("send.v2.json")).toBe("out/send.v2.safe-tx.json");
    for (const bad of ["../x.json", "/abs.json", "a/../x.json", "a//x.json", "./x.json", "x.toml", ".json", "a b.json"]) {
      expect(() => scaffoldOutputPath(bad)).toThrow("invalid input path");
    }
  });
});

describe("scaffoldClaim", () => {
  const v = vector("signed-send");
  const input = parseScaffoldInput(JSON.stringify(v.input) + "\n");
  const config = {
    producerRepo: "https://github.com/example/ops", sourceRpcEnv: "OPTIMISM_RPC_URL", sourceBlock: 123n,
    safeNetwork: "optimism", inputPath: "proposals/send-9/input.json",
  };
  const proposal = async (): Promise<ScaffoldProposal> => scaffoldProposal(mockRpc(input, v.reads), input, 1n);

  it("names the kind's script, its input and the envelope's Safe, nonce, version and hash", async () => {
    const claim = scaffoldClaim(await proposal(), config);
    expect(claim).toBe(`producer_repo = "https://github.com/example/ops"
producer_commit = "<commit containing proposals/send-9/input.json>"
producer_setup = "${DEFAULT_PRODUCER_SETUP}"

[[run]]
script = "${scaffoldScript("signed-send")}"
rpc_env = "OPTIMISM_RPC_URL"
fork_block = "123"

[run.env]
CROSSECUTE_INPUT = "proposals/send-9/input.json"

[[run.claim]]
output_path = "out/proposals/send-9/input.safe-tx.json"
input_format = "safe-eip712"
safe_network = "optimism"
safe_address = "0x1111111111111111111111111111111111111111"
safe_nonce = "9"
safe_version = "1.5.0"
expected_safe_tx_hash = "${v.safeTxHash}"
`);
    expect(scaffoldScript("signed-send")).toBe("node_modules/@crossecute/sdk/contracts/SignedSendScript.sol:SignedSendScript");
  });

  it("takes an overriding setup and a full commit, and refuses what Forge Attest would misread", async () => {
    const p = await proposal();
    const commit = "a".repeat(40);
    const claim = scaffoldClaim(p, { ...config, producerCommit: commit, producerSetup: "npm ci --ignore-scripts" });
    expect(claim).toContain(`producer_commit = "${commit}"`);
    expect(claim).toContain('producer_setup = "npm ci --ignore-scripts"');
    expect(() => scaffoldClaim(p, { ...config, producerCommit: "abc123" })).toThrow("full lowercase producer commit");
    expect(() => scaffoldClaim(p, { ...config, producerSetup: 'echo "x"' })).toThrow("producerSetup");
    expect(() => scaffoldClaim(p, { ...config, sourceRpcEnv: "rpc url" })).toThrow("sourceRpcEnv");
    expect(() => scaffoldClaim(p, { ...config, inputPath: "../input.json" })).toThrow("invalid input path");
  });

  it("requires Safe 1.5.0 for signed kinds and takes the Safe's version for relays", async () => {
    const p = await proposal();
    expect(() => scaffoldClaim({ ...p, safeVersion: "1.4.1" }, config)).toThrow("needs Safe 1.5.0");
    await expect(scaffoldProposal(mockRpc(input, { ...v.reads, safeVersion: "1.4.1" }), input, 1n)).rejects.toThrow("needs Safe 1.5.0");
    const relay = vector("authority-relay");
    const relayInput = parseScaffoldInput(JSON.stringify(relay.input) + "\n");
    const relayProposal = await scaffoldProposal(mockRpc(relayInput, relay.reads), relayInput, 1n);
    expect(scaffoldClaim(relayProposal, config)).toContain('safe_version = "1.4.1"');
  });

  it("refuses a spent nonce and an envelope for another Safe", async () => {
    await expect(scaffoldProposal(mockRpc(input, { ...v.reads, safeNonce: "10" }), input, 1n)).rejects.toThrow("is spent");
    const p = await proposal();
    expect(() => scaffoldClaim({ ...p, envelope: { ...p.envelope, safe: "0x0000000000000000000000000000000000000002" } }, config))
      .toThrow("not for the input's Safe");
  });
});

describe("crossecute scaffold", () => {
  const send = vector("signed-send");
  const base = {
    producerRepo: "https://github.com/example/ops", safeNetwork: "optimism", sourceRpcEnv: "OPTIMISM_RPC_URL",
    sourceBlock: "123", safe: send.input.safe, nonce: send.input.nonce, registry: send.input.registry,
  };
  const rpcFor = (input: ScaffoldInput, reads: Reads) => {
    const rpc = mockRpc(input, reads) as object;
    return (env: string) => {
      expect(env).toBe("OPTIMISM_RPC_URL");
      return { ...rpc, getChainId: async () => 10 } as never;
    };
  };

  it("writes the canonical input and its claim into a new directory and refuses to overwrite", async () => {
    const root = mkdtempSync(join(tmpdir(), "crossecute-scaffold-"));
    const input = parseScaffoldInput(JSON.stringify(send.input) + "\n");
    const config = {
      ...base, transmitter: send.input.transmitter, destinationChainId: send.input.destinationChainId,
      calls: send.input.calls, attributes: send.input.attributes,
    };
    const files = await scaffoldFromConfig("signed-send", config, "proposals/send-9", rpcFor(input, send.reads), { root, log: () => {} });
    expect(files!.safeTxHash).toBe(send.safeTxHash);
    expect(readFileSync(join(root, "proposals/send-9/input.json"), "utf8")).toBe(JSON.stringify(send.input) + "\n");
    const claim = readFileSync(join(root, "proposals/send-9/attest.toml"), "utf8");
    expect(claim).toContain('CROSSECUTE_INPUT = "proposals/send-9/input.json"');
    const bundle = parseDeliveryBundle(readFileSync(join(root, "proposals/send-9/unsigned-bundle.json"), "utf8"));
    expect(claim).toContain(`expected_safe_tx_hash = "${bundle.safeTxHash}"`);
    expect(bundle.evidence.signedSafeTx.signatures).toBe("0x");
    await expect(scaffoldFromConfig("signed-send", config, "proposals/send-9", rpcFor(input, send.reads), { root, log: () => {} }))
      .rejects.toThrow("EEXIST");
    await expect(scaffoldFromConfig("signed-send", config, "../send-9", rpcFor(input, send.reads), { root, log: () => {} }))
      .rejects.toThrow("invalid input path");
    expect(existsSync(join(root, "../send-9"))).toBe(false);
  });

  it("reads a Merkle package file for register-root", async () => {
    const root = mkdtempSync(join(tmpdir(), "crossecute-scaffold-"));
    const destination = encodeEvm(8453n, "0x0000000000000000000000000000000000000003");
    const merkle = buildMerklePackage([{ destination, nonce: 0n, validAfter: 0n, deadline: 100n, calls: "0x1234", attributes: [] }],
      [{ destination, nextNonce: 0n }]);
    const merklePath = join(root, "merkle.json");
    writeFileSync(merklePath, serializeMerklePackage(merkle));
    const config = { ...base, transmitter: "0x5555555555555555555555555555555555555555", merkle: merklePath };
    const input = {
      kind: "register-root", chainId: 10n, safe: base.safe, nonce: 9n, registry: base.registry, transmitter: config.transmitter, merkle,
    } as ScaffoldInput;
    const files = await scaffoldFromConfig("register-root", config, "root-9", rpcFor(input, { safeVersion: "1.5.0", safeNonce: "7" }), { root, log: () => {} });
    const bundle = parseDeliveryBundle(readFileSync(join(root, "root-9/unsigned-bundle.json"), "utf8"));
    expect(readFileSync(join(root, "root-9/attest.toml"), "utf8")).toContain(`expected_safe_tx_hash = "${bundle.safeTxHash}"`);
    expect(bundle.merkle?.root).toBe(merkle.root);
    const parsed = parseScaffoldInput(files!.input);
    expect(parsed.kind === "register-root" && parsed.merkle.root).toBe(merkle.root);
    const { args } = decodeFunctionData({ abi: signedTransmitterAbi, data: (await scaffoldProposal(
      rpcFor(input, { safeVersion: "1.5.0", safeNonce: "7" })("OPTIMISM_RPC_URL"), parsed, 1n)).envelope.tx.data });
    expect(args).toEqual([merkle.root]);
  });

  it("reads each kind's config fields, chain-derived ones replaced, before any chain read", async () => {
    const noRpc = () => { throw new Error("no rpc"); };
    const claim = "producerRepo, safeNetwork, sourceRpcEnv, sourceBlock, safe, nonce, registry";
    for (const [kind, required, optional] of [
      ["signed-send", "transmitter, destinationChainId, calls, attributes", ", feeBufferBps"],
      ["register-root", "transmitter, merkle", ""],
      ["signed-bootstrap", "transmitter, destinationChainId, setupCalls, attributes, guardFromBlock", ", feeBufferBps"],
      ["authority-relay", "relays, guardFromBlock", ", multicall"],
    ]) {
      await expect(scaffoldFromConfig(kind, base, "x", noRpc)).rejects.toThrow(
        `config: fields must be exactly ${claim}, ${required} and optionally producerCommit, producerSetup${optional}`);
    }
    const relay = {
      destinationRpcEnv: "BASE_RPC_URL", destinationBlock: "5", transmitter: base.safe, receiver: base.registry, attributes: [],
    };
    const relayConfig = { ...base, guardFromBlock: "1", relays: [relay] };
    await expect(scaffoldFromConfig("authority-relay", { ...relayConfig, relays: [{ ...relay, receiver: "0x12" }] }, "x", noRpc))
      .rejects.toThrow("config.relays[0].receiver: not an address");
    await expect(scaffoldFromConfig("authority-relay", { ...relayConfig, relays: [{ ...relay, previousHead: base.safe }] }, "x", noRpc))
      .rejects.toThrow("config.relays[0]: fields must be exactly");
    const bootstrap = {
      ...base, transmitter: base.safe, destinationChainId: "8453", setupCalls: send.input.calls, attributes: [], guardFromBlock: "1",
    };
    for (const [kind, config] of [["authority-relay", relayConfig], ["signed-bootstrap", bootstrap]] as const) {
      await expect(scaffoldFromConfig(kind, config, "x", noRpc)).rejects.toThrow("no rpc");
    }
  });

  it("refuses an unknown kind or config field", async () => {
    await expect(scaffoldFromConfig("relay", base, "x", () => { throw new Error("no rpc"); })).rejects.toThrow("unknown scaffold kind");
    await expect(scaffoldFromConfig("register-root", { ...base, transmitter: base.safe, merkle: "m.json", extra: 1 }, "x",
      () => { throw new Error("no rpc"); })).rejects.toThrow("fields must be exactly");
  });
});
