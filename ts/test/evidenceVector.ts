import { readFileSync } from "node:fs";
import {
  type Address, type Hex, type PublicClient, RawContractError, createPublicClient, custom, getAddress, toEventSelector, toHex,
} from "viem";
import { expect } from "vitest";
import { crossecuteGuardAbi, decodeAuthorityGraph, sourceAuthorityGuardAbi } from "../src/index.js";

// Recorded from protocol's own guard, Safes and conduits by scripts/evidence-vectors.py. The same run
// delivers the recovered evidence to a source transmitter (`relayCalldata`) and a receiver (`submitCalldata`).
export type Log = { blockNumber: number; logIndex: number; topics: Hex[]; data: Hex };
export type RecordedCall = { to: Address; data: Hex; ok: boolean; result: Hex };
export const vector: { values: Record<string, Hex>; logs: Log[]; calls: RecordedCall[] } = JSON.parse(
  readFileSync(new URL("../../vectors/evidence.json", import.meta.url), "utf8"),
);
export const v = vector.values;
export const [guard, safe, child, lone, transmitter] =
  [v.guard, v.safe, v.child, v.lone, v.transmitter].map((a) => getAddress(a));
export const chainId = 10n;
export const receiverGraph = decodeAuthorityGraph(v.receiverGraph);

const topicOf = (name: string) => toEventSelector(
  [...crossecuteGuardAbi, ...sourceAuthorityGuardAbi].find((e) => e.type === "event" && e.name === name) as never,
);
export const topics = {
  activated: topicOf("AuthorityActivated"), executed: topicOf("AuthorityUpdateExecuted"),
  published: topicOf("AuthorityPublished"), leaf: topicOf("LeafPublished"), registration: topicOf("RootRegistrationPublished"),
};

export type Tamper = {
  logs?: (logs: Log[]) => Log[];
  call?: (call: RecordedCall) => RecordedCall;
};

/** A client that serves the recorded history, optionally altered. Any other request fails the test. */
export function recordedClient(
  { logs = (l) => l, call = (c) => c }: Tamper = {}, blockNumber = 100n,
): Pick<PublicClient, "readContract" | "getLogs"> {
  const served = logs(vector.logs);
  return createPublicClient({
    transport: custom({
      async request({ method, params }: { method: string; params: any[] }) {
        if (method === "eth_getLogs") {
          const [filter] = params;
          expect(filter.address.toLowerCase()).toBe(guard.toLowerCase());
          return served.filter((l) =>
            BigInt(l.blockNumber) >= BigInt(filter.fromBlock) && BigInt(l.blockNumber) <= BigInt(filter.toBlock) &&
            (filter.topics as (Hex | Hex[] | null)[]).every((t, i) => t === null || [t].flat().includes(l.topics[i]))
          ).map((l) => ({
            address: guard, topics: l.topics, data: l.data, blockNumber: toHex(l.blockNumber), logIndex: toHex(l.logIndex),
            transactionHash: toHex(l.blockNumber, { size: 32 }), transactionIndex: "0x0",
            blockHash: toHex(l.blockNumber, { size: 32 }), removed: false,
          }));
        }
        if (method === "eth_call") {
          const [{ to, data }, block] = params;
          expect(BigInt(block)).toBe(blockNumber);
          const recorded = vector.calls.find((c) => c.to.toLowerCase() === to.toLowerCase() && c.data === data);
          if (!recorded) throw new Error(`unrecorded call to ${to}: ${data}`);
          const { ok, result } = call(recorded);
          if (!ok) throw new RawContractError({ data: result, message: "execution reverted" });
          return result;
        }
        throw new Error(`unexpected ${method}`);
      },
    }, { retryCount: 0 }),
  });
}

export const without = (drop: Log) => (logs: Log[]) => logs.filter((l) => l !== drop);
export const replace = (old: Log, next: Partial<Log>) => (logs: Log[]) => logs.map((l) => l === old ? { ...l, ...next } : l);
export const flipByte = (data: Hex, at: number): Hex => {
  const i = 2 + 2 * at;
  return `${data.slice(0, i)}${(parseInt(data.slice(i, i + 2), 16) ^ 1).toString(16).padStart(2, "0")}${data.slice(i + 2)}` as Hex;
};
