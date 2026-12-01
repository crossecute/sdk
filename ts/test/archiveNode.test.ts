import { toEventSelector } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { crossecuteGuardAbi, sourceAuthorityGuardAbi } from "../src/index.js";
import { type Node, anvilAvailable, startAnvil } from "./node/anvil.js";
import { type History, replayHistory } from "./node/history.js";
import { releaseMissing } from "./node/release.js";

const problem = !anvilAvailable() ? "anvil is not on PATH" : releaseMissing();
if (problem && process.env.CROSSECUTE_REQUIRE_NODE) throw new Error(`the node tests are required: ${problem}`);

describe.skipIf(problem)("history on a local node", () => {
  let node: Node;
  let history: History;
  beforeAll(async () => {
    node = await startAnvil();
    history = await replayHistory(node);
  }, 120_000);
  afterAll(() => node?.stop());

  it("leaves the guard's evidence on the chain, in the order replayed", async () => {
    const { rpc, guard, guardFromBlock, blocks } = history;
    const logs = await rpc.getLogs({ address: guard, fromBlock: guardFromBlock, toBlock: await rpc.getBlockNumber() });
    const events = [...crossecuteGuardAbi, ...sourceAuthorityGuardAbi].filter((e) => e.type === "event");
    const at = (name: string) => {
      const topic = toEventSelector(events.find((e) => e.name === name) as never);
      return logs.filter((l) => l.topics[0] === topic).map((l) => l.blockNumber);
    };
    expect(at("AuthorityActivated")).toEqual([blocks.activatedChild, blocks.activatedSafe]);
    expect(at("LeafPublished")).toEqual([blocks.published, blocks.published, blocks.published]);
    expect(at("RootRegistrationPublished")).toEqual([blocks.registered]);
    expect(at("AuthorityPublished")).toEqual([blocks.changed, blocks.adopted]);
    expect(at("NestedSafeApprovalCached")).toEqual([blocks.approved, blocks.reapproved]);
  });

  it("overwrites the cached approval after the registration", () => {
    const { atRegistration, now } = history.approvals;
    // Two owners signed the first approval at threshold 2, one the second at threshold 1.
    expect((atRegistration.signatures.length - 2) / 2).toBe(130);
    expect((now.signatures.length - 2) / 2).toBe(65);
    expect(now.safeTx.nonce).toBeGreaterThan(atRegistration.safeTx.nonce);
  });
});
