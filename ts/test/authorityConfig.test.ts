import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { type Address, type Hex, toHex, zeroHash } from "viem";
import {
  type AuthorityGraph, type AuthorityProposal, parseAuthorityConfig, parseAuthoritySignatures, queueAuthoritySignatures,
  serializeAuthoritySignatures, signedDispatchTx,
} from "../src/index.js";

const address = (n: number) => toHex(n, { size: 20 }) as Address;
const [safe, multicall, multiSend, child] = [address(0x10), address(0x11), address(0x12), address(0x13)];
const owners = [address(0x23), address(0x21), address(0x22)];
type Owners = AuthorityGraph["nodes"][number]["record"]["owners"];
const graph = (threshold: bigint, list: Owners = owners.map((owner) => ({ owner, kind: 0 as const }))): AuthorityGraph => ({
  nodes: [{ position: zeroHash, record: { safe, threshold, owners: list } }],
});
const config = {
  rpcEnv: "SOURCE_RPC_URL", chainId: "10", safe, nonce: "7", guardFromBlock: "100", multicall,
  newGraph: { nodes: [{ position: zeroHash, record: { safe, threshold: "2", owners: owners.map((owner) => ({ owner, kind: "0" })) } }] },
  action: { kind: "select" },
};

describe("authority config", () => {
  it("reads the Safe authority guide's example", () => {
    const guide = readFileSync(new URL("../../docs/safe-authority.md", import.meta.url), "utf8");
    const [, example] = guide.match(/### Prepare an authority update from the command line[^]*?```json\n([^]*?)```/)!;
    expect(parseAuthorityConfig(JSON.parse(example)).action.kind).toBe("ownership");
  });

  it("reads each action kind", () => {
    expect(parseAuthorityConfig(config).action).toEqual({ kind: "select" });
    expect(parseAuthorityConfig({ ...config, action: { kind: "activate" } }).action).toEqual({ kind: "activate" });
    const ownership = { kind: "ownership", multiSend, mutations: ["0x0D582F13"] };
    expect(parseAuthorityConfig({ ...config, action: ownership }).action).toEqual({ ...ownership, mutations: ["0x0d582f13"] });
    expect(parseAuthorityConfig({ ...config, logRange: "500" }).logRange).toBe(500n);
  });

  it.each([
    ["an unknown action", { action: { kind: "remove" } }, "config.action.kind: not activate, select or ownership"],
    ["fields another action takes", { action: { kind: "select", multiSend } }, "config.action: fields must be exactly kind"],
    ["an ownership change without mutations", { action: { kind: "ownership", multiSend } }, "config.action: fields must be exactly"],
    ["an unknown field", { guard: safe }, "config: fields must be exactly"],
    ["an invalid RPC variable", { rpcEnv: "source-rpc" }, "invalid environment variable name"],
    ["an owner kind other than 0 or 1", { newGraph: { nodes: [{ ...config.newGraph.nodes[0], record: {
      ...config.newGraph.nodes[0].record, owners: [{ owner: safe, kind: "2" }],
    } }] } }, "not 0 or 1"],
  ])("refuses %s", (_, change, message) => {
    expect(() => parseAuthorityConfig({ ...config, ...change })).toThrow(message);
  });
});

describe("authority signatures file", () => {
  const signatures = {
    version: "1" as const, safeTxHash: toHex(1, { size: 32 }), signatures: toHex(2, { size: 65 }),
    nestedApprovals: [{
      childSafe: child, messageHash: toHex(3, { size: 32 }),
      approval: { safeTx: signedDispatchTx(10n, child, address(0x14), 1n, "0x").tx, signatures: toHex(4, { size: 65 }) },
    }],
  };

  it("round-trips, with and without live signatures", () => {
    expect(parseAuthoritySignatures(serializeAuthoritySignatures(signatures))).toEqual(signatures);
    const live = { ...signatures, liveSignatures: toHex(5, { size: 65 }) };
    expect(parseAuthoritySignatures(serializeAuthoritySignatures(live))).toEqual(live);
  });

  it("refuses another version and names a malformed field by its path", () => {
    const json = JSON.parse(serializeAuthoritySignatures(signatures));
    expect(() => parseAuthoritySignatures(JSON.stringify({ ...json, version: "2" })))
      .toThrow('signatures.version: unsupported signatures version "2"');
    json.nestedApprovals[0].approval.safeTx.operation = "2";
    expect(() => parseAuthoritySignatures(JSON.stringify(json))).toThrow("signatures.nestedApprovals[0].approval.safeTx.operation");
  });
});

describe("signatures from Safe Queue", () => {
  const envelope = signedDispatchTx(10n, safe, address(0x30), 7n, "0x");
  const proposal = (current: AuthorityGraph, next = current): AuthorityProposal =>
    ({ envelope, guard: address(0x31), currentGraph: current, newGraph: next, childUpdates: [] });
  const reader = (confirmed: Address[]) => ({
    confirmedOwners: vi.fn(async () => confirmed),
    exportSignatures: vi.fn(async (_: unknown, chosen: readonly Address[]) => `0x${chosen.length}` as Hex),
  });

  it("exports the lowest-addressed confirmed EOA owners up to the threshold", async () => {
    const queue = reader([owners[0], address(0x99), owners[2], owners[1]]);
    await queueAuthoritySignatures(queue, proposal(graph(2n)));
    expect(queue.exportSignatures).toHaveBeenCalledWith(envelope, [owners[1], owners[2]]);
  });

  it("checks an activation against the new graph's root", async () => {
    const queue = reader([owners[0]]);
    await queueAuthoritySignatures(queue, proposal({ nodes: [] }, graph(1n)));
    expect(queue.exportSignatures).toHaveBeenCalledWith(envelope, [owners[0]]);
  });

  it("does not count a nested Safe owner's confirmation", async () => {
    const queue = reader([owners[0], child]);
    const mixed = graph(2n, [{ owner: owners[0], kind: 0 }, { owner: child, kind: 1 }]);
    await expect(queueAuthoritySignatures(queue, proposal(mixed)))
      .rejects.toThrow(`Safe Queue holds 1 of the 2 EOA confirmations ${safe} needs`);
    expect(queue.exportSignatures).not.toHaveBeenCalled();
  });
});
