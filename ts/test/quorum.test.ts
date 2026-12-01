import { type Hex, concatHex, keccak256, pad, size, sliceHex, toHex, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";
import {
  type AuthorityGraph, requireSafeQuorum, safeMessageHash, safeSignatureEntries, visitNestedApprovals,
} from "../src/index.js";

const accounts = [1, 2, 3].map((n) => privateKeyToAccount(toHex(n, { size: 32 })))
  .sort((a, b) => BigInt(a.address) < BigInt(b.address) ? -1 : 1);
const safe = toHex(0x5afe, { size: 20 });
const authority: AuthorityGraph = { nodes: [{
  position: zeroHash,
  record: { safe, threshold: 2n, owners: accounts.slice(0, 2).map((a) => ({ owner: a.address, kind: 0 as const })) },
}] };
const digest = keccak256("0x01");
const sign = (i: number) => accounts[i].sign({ hash: digest });
/** `v` 31 or 32: a signature of the `eth_sign` digest. */
async function ethSign(i: number): Promise<Hex> {
  const signature = await accounts[i].signMessage({ message: { raw: digest } });
  return concatHex([sliceHex(signature, 0, 64), toHex(Number(sliceHex(signature, 64)) + 4, { size: 1 })]);
}
const check = (signatures: Hex) =>
  requireSafeQuorum({ chainId: 10n, safe, authority, digest, signatures, approvalOf: vi.fn() });

describe("Safe quorum", () => {
  it("accepts typed-data and eth_sign entries, ignoring trailing bytes", async () => {
    await expect(check(concatHex([await sign(0), await sign(1), "0xc0ffee"]))).resolves.toEqual([]);
    await expect(check(concatHex([await ethSign(0), await sign(1)]))).resolves.toEqual([]);
  });

  it("refuses unordered, repeated and unknown signers", async () => {
    await expect(check(concatHex([await sign(1), await sign(0)]))).rejects.toThrow("not ascending");
    await expect(check(concatHex([await sign(0), await sign(0)]))).rejects.toThrow("not ascending");
    await expect(check(concatHex([await sign(0), await sign(2)]))).rejects.toThrow("is not an owner");
  });

  it("refuses a graph rooted at another Safe", async () => {
    await expect(requireSafeQuorum({
      chainId: 10n, safe: accounts[2].address, authority, digest, signatures: "0x", approvalOf: vi.fn(),
    })).rejects.toThrow("wrong authority root");
  });

  it("refuses an EOA owner's contract signature and unsupported types", async () => {
    const contract = concatHex([pad(accounts[0].address), toHex(130, { size: 32 }), "0x00"]);
    await expect(check(concatHex([contract, await sign(1), toHex(0, { size: 32 })]))).rejects.toThrow("is not an owner");
    const typed = await sign(0);
    for (const [type, message] of [[1, "v = 1"], [29, "unsupported signature type v = 29"]] as const) {
      await expect(check(concatHex([sliceHex(typed, 0, 64), toHex(type, { size: 1 }), await sign(1)])))
        .rejects.toThrow(message);
    }
    await expect(check(concatHex([toHex(0, { size: 64 }), "0x1b", await sign(1)]))).rejects.toThrow("does not recover");
  });

  it("bounds contract signature payloads as Safe does", () => {
    const entry = (offset: number) => concatHex([pad(safe), toHex(offset, { size: 32 }), "0x00"]);
    const word = toHex(0, { size: 32 });
    expect(safeSignatureEntries(concatHex([entry(65), word]), 1n)[0].contract!.payload).toBe("0x");
    expect(size(safeSignatureEntries(concatHex([entry(65), toHex(2, { size: 32 }), "0xabcd"]), 1n)[0].contract!.payload)).toBe(2);
    // Inside the static part, past the end, and a length longer than the blob.
    for (const blob of [concatHex([entry(0), word]), concatHex([entry(66), word]),
      concatHex([entry(65), toHex(1, { size: 32 })])]) {
      expect(() => safeSignatureEntries(blob, 1n)).toThrow("malformed contract signature");
    }
    expect(() => safeSignatureEntries(concatHex([entry(1000), word]), 1n)).toThrow("malformed contract signature");
    // An offset into the static part that would read a zero length from the first entry's `r`.
    expect(() => safeSignatureEntries(concatHex([word, word, "0x1b", entry(0), word]), 2n))
      .toThrow("malformed contract signature");
    expect(() => safeSignatureEntries(entry(65), 2n)).toThrow("shorter than the threshold");
  });
});

describe("nested approval walk", () => {
  const contract = (owner: number, offset: number) =>
    concatHex([pad(toHex(owner, { size: 20 })), toHex(offset, { size: 32 }), "0x00"]);
  const dynamic = (payload: Hex) => concatHex([toHex(size(payload), { size: 32 }), payload]);
  const walk = async (signatures: Hex, limit = 100) => {
    const asked: string[] = [];
    const complete = await visitNestedApprovals({
      chainId: 10n, digest, signatures, limit,
      async approvalOf(childSafe, messageHash) { asked.push(`${childSafe}:${messageHash}`); return undefined; },
    });
    return { asked, complete };
  };

  it("asks for each empty contract entry at its own depth, without a graph", async () => {
    // One entry inline over another with no signature of its own, then an EOA entry.
    const inner = concatHex([contract(0xc2, 65), dynamic("0x")]);
    const blob = concatHex([contract(0xc1, 195), contract(0xc3, 195 + 32 + size(inner)), await sign(0), dynamic(inner), dynamic("0x")]);
    const { asked, complete } = await walk(blob);
    const hashOf = (child: number, parent: Hex) => safeMessageHash(10n, toHex(child, { size: 20 }), parent);
    expect(complete).toBe(true);
    expect(asked.map((entry) => entry.split(":")[1])).toEqual([hashOf(0xc2, hashOf(0xc1, digest)), hashOf(0xc3, digest)]);
  });

  it("stops at its limit on entries that share one nested blob", async () => {
    // Sixteen entries per level, all pointing at the level below: 16^6 paths.
    let blob: Hex = concatHex([contract(0xff, 65), dynamic("0x")]);
    for (let level = 0; level < 6; level++) {
      blob = concatHex([...Array.from({ length: 16 }, (_, i) => contract(i + 2, 16 * 65)), dynamic(blob)]);
    }
    const { asked, complete } = await walk(blob);
    expect(complete).toBe(false);
    expect(asked.length).toBeLessThanOrEqual(100);
  });

  it("finds nothing in a blob that is not signatures", async () => {
    await expect(walk("0x")).resolves.toEqual({ asked: [], complete: true });
    await expect(walk(contract(0xc1, 0))).resolves.toEqual({ asked: [], complete: true });
  });
});
