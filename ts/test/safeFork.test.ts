import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { multiSendCallOnly, parseSafeTxTypedData, safeTxHashes } from "../src/safeTx.js";

// Written by fork/SafeHashFork.t.sol (`FOUNDRY_PROFILE=fork forge test`): typed data from `_writeSafeTx`
// and the live Safe's own `getTransactionHash` and `domainSeparator`, per launch chain.
type Vector = {
  chain: string;
  chainId: string;
  safes: {
    version: string;
    deployment: string;
    singleton: string;
    safe: string;
    domainSeparator: string;
    safeTxHash: string;
    typedData: unknown;
  }[];
};

const chains = ["ethereum", "base", "arbitrum", "fraxtal"] as const;
const vectors: Vector[] = chains.map((chain) =>
  JSON.parse(readFileSync(new URL(`../../vectors/safe-fork-${chain}.json`, import.meta.url), "utf8")),
);

describe("Safe hashes from live Safes", () => {
  it("covers every supported deployment and both singletons on each launch chain", () => {
    const listed = ["1.3.0 canonical", "1.3.0 eip155", "1.4.1 canonical", "1.5.0 canonical"];
    for (const v of vectors) {
      // Fraxtal has no Safe 1.5.0 (crossecute/protocol#169).
      const expected = v.chain === "fraxtal" ? listed.filter((d) => !d.startsWith("1.5.0")) : listed;
      const seen = v.safes.map((s) => `${s.version} ${s.deployment}`);
      expect(seen, v.chain).toEqual(expected.flatMap((d) => [d, d]));
      expect(new Set(v.safes.map((s) => s.singleton)).size, v.chain).toBe(seen.length);
    }
  });

  it.each(vectors.flatMap((v) => v.safes.map((s) => [`${v.chain} ${s.version} ${s.deployment} ${s.singleton}`, v, s] as const)))(
    "%s: safeTxHashes matches the Safe's getTransactionHash",
    (_, v, s) => {
      const envelope = parseSafeTxTypedData(JSON.stringify(s.typedData));
      expect(envelope.chainId).toBe(BigInt(v.chainId));
      expect(envelope.safe).toBe(getAddress(s.safe));
      const hashes = safeTxHashes(envelope);
      expect(hashes.domainHash).toBe(s.domainSeparator);
      expect(hashes.safeTxHash).toBe(s.safeTxHash);
      expect(multiSendCallOnly[s.version].addresses).toContain(envelope.tx.to);
    },
  );
});
