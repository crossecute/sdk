import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Hex, decodeFunctionData, toEventSelector, toHex } from "viem";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  EvidenceArchive, EvidenceSource, InvalidSignedEvidence, authorityGraphHash, crossecuteGuardAbi, encodeAuthorityGraph,
  loadAuthoritySubmission, saveAuthoritySubmission, signedReceiverAbi, sourceAuthorityGuardAbi,
} from "../src/index.js";
import { runCli } from "./cli.js";
import { type Node, type Proxy, Refusal, anvilAvailable, startAnvil, startProxy } from "./node/anvil.js";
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

  it("saves the submissions that the guard then publishes, byte for byte", async () => {
    const { rpc, guard, guardFromBlock, submissions, safe, child } = history;
    const published = await rpc.getLogs({
      address: guard, event: sourceAuthorityGuardAbi.find((e) => e.name === "AuthorityPublished")!,
      fromBlock: guardFromBlock, toBlock: await rpc.getBlockNumber(), strict: true,
    });
    expect(published.map(({ args }) => [args.sourceSafe, args.updateHead, args.submission]))
      .toEqual(submissions.map(({ safe, updateHead, bytes }) => [safe, updateHead, bytes]));
    expect(submissions.map(({ safe }) => safe)).toEqual([child, safe]);
    const saved = await mkdtemp(join(tmpdir(), "crossecute-saved-"));
    try {
      for (const record of submissions) {
        await saveAuthoritySubmission(saved, record);
        expect(await loadAuthoritySubmission(saved, record)).toMatchObject(record);
      }
    } finally {
      await rm(saved, { recursive: true, force: true });
    }
  });

  let directory: string;
  let source: Proxy;
  let destination: Proxy;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "crossecute-node-"));
    source = await startProxy(node.url);
    destination = await startProxy(node.url);
  });
  afterEach(async () => {
    await Promise.all([source.stop(), destination.stop(), rm(directory, { recursive: true, force: true })]);
  });

  const config = (at: string, extra: object = {}) => ({
    directory: at, chainId: String(history.chainId), guard: history.guard, guardFromBlock: String(history.guardFromBlock),
    rpcEnv: "SOURCE_RPC_URL", ...extra,
  });
  async function configFile(name: string, extra: object = {}) {
    const path = join(directory, `${name}.json`);
    await writeFile(path, JSON.stringify(config(join(directory, name), extra)));
    return path;
  }

  /** Runs the CLI in this process, as `crossecute <args>` with the proxies' URLs in the environment. */
  const crossecute = (args: string[], env: Record<string, string | undefined> = {}) =>
    // The proxies exist only once a test's `beforeEach` has run, so a hook that runs earlier names its URLs itself.
    runCli(args, { SOURCE_RPC_URL: source?.url, RECEIVER_RPC_URL: destination?.url, ...env });

  const finalizedBlock = async () =>
    BigInt((await node.rpc("eth_getBlockByNumber", ["finalized", false]) as { number: string }).number);
  const guardLogs = async (toBlock: bigint) => (await history.rpc.getLogs({
    address: history.guard, fromBlock: history.guardFromBlock, toBlock,
  })).map(({ blockNumber, logIndex, transactionHash, topics, data }) => ({ blockNumber, logIndex, transactionHash, topics, data }));
  const archived = async (at: string) => {
    const archive = await EvidenceArchive.open(at, { chainId: history.chainId, guard: history.guard });
    const logs = archive.cursor === undefined ? [] : archive.logs(history.guardFromBlock, archive.cursor)
      .map(({ blockNumber, logIndex, transactionHash, topics, data }) => ({ blockNumber, logIndex, transactionHash, topics, data }));
    return { archive, logs };
  };
  const span = (params: any[]) => BigInt(params[0].toBlock) - BigInt(params[0].fromBlock) + 1n;
  async function files(dir: string, prefix = ""): Promise<Record<string, string>> {
    const found: Record<string, string> = {};
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) Object.assign(found, await files(join(dir, entry.name), `${prefix}${entry.name}/`));
      else found[`${prefix}${entry.name}`] = await readFile(join(dir, entry.name), "utf8");
    }
    return found;
  }

  describe("sync", () => {
    beforeAll(() => node.mine(3));

    it("archives the finalized history in segments and log requests smaller than the history", async () => {
      const finalized = await finalizedBlock();
      expect(finalized - history.guardFromBlock).toBeGreaterThan(16n);
      const path = await configFile("small", { segmentBlocks: "4", logRange: "3" });
      const run = await crossecute(["archive", "sync", path]);
      expect(run).toMatchObject({ status: 0, stderr: "" });
      expect(run.stdout).toContain(`Archived through block ${finalized}; finalized block ${finalized}.`);

      const { archive, logs } = await archived(join(directory, "small"));
      expect(archive.cursor).toBe(finalized);
      expect(archive.segments.length).toBe(Number((finalized - history.guardFromBlock) / 4n) + 1);
      expect(logs).toEqual(await guardLogs(finalized));
      const requests = source.requests.filter((r) => r.method === "eth_getLogs");
      expect(requests.length).toBeGreaterThan(archive.segments.length);
      expect(requests.every((r) => span(r.params) <= 3n)).toBe(true);
      // The approval was read where the registration was recorded, not at the finalized block.
      const reads = source.requests.filter((r) => r.method === "eth_call").map((r) => r.params[1]);
      expect(reads).toContain(toHex(history.blocks.registered));
      expect(source.requests.some((r) => r.method === "eth_getBlockByNumber" && r.params[0] === "finalized")).toBe(true);
    });

    it("archives the same history with the default bounds in one segment", async () => {
      const run = await crossecute(["archive", "sync", await configFile("whole")]);
      expect(run.status).toBe(0);
      const { archive, logs } = await archived(join(directory, "whole"));
      expect(archive.segments).toHaveLength(1);
      expect(logs).toEqual(await guardLogs(await finalizedBlock()));
    });

    it("shrinks the requests a provider refuses", async () => {
      source.intercept = ({ method, params }) => {
        if (method === "eth_getLogs" && span(params) > 5n) throw new Refusal("query exceeds max block range of 5");
      };
      const run = await crossecute(["archive", "sync", await configFile("limited", { segmentBlocks: "16", logRange: "16" })]);
      expect(run).toMatchObject({ status: 0, stderr: "" });
      const requests = source.requests.filter((r) => r.method === "eth_getLogs");
      expect(requests.filter((r) => span(r.params) > 5n).length).toBeGreaterThan(0);
      expect((await archived(join(directory, "limited"))).logs).toEqual(await guardLogs(await finalizedBlock()));
    });

    it("stops at an unreadable block, and a rerun finishes with the files an uninterrupted run writes", async () => {
      const bounds = { segmentBlocks: "4", logRange: "4" };
      expect((await crossecute(["archive", "sync", await configFile("whole", bounds)])).status).toBe(0);

      source.intercept = ({ method, params }) => {
        if (method === "eth_getLogs" && BigInt(params[0].toBlock) >= history.blocks.registered) throw new Refusal("provider unavailable");
      };
      const path = await configFile("resumed", bounds);
      const failed = await crossecute(["archive", "sync", path]);
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain("provider unavailable");
      const partial = (await archived(join(directory, "resumed"))).archive.cursor!;
      expect(partial).toBeGreaterThanOrEqual(history.guardFromBlock);
      expect(partial).toBeLessThan(history.blocks.registered);

      source.intercept = undefined;
      expect((await crossecute(["archive", "sync", path])).status).toBe(0);
      expect(await files(join(directory, "resumed"))).toEqual(await files(join(directory, "whole")));
    });

    it("reports the lag of an interrupted sync, and none once a rerun finishes", async () => {
      const path = await configFile("lagging", { segmentBlocks: "4", logRange: "4" });
      source.intercept = ({ method, params }) => {
        if (method === "eth_getLogs" && BigInt(params[0].toBlock) >= history.blocks.registered) throw new Refusal("provider unavailable");
      };
      expect((await crossecute(["archive", "sync", path])).status).toBe(1);
      const before = await files(join(directory, "lagging"));
      const finalized = await finalizedBlock();
      const { archive } = await archived(join(directory, "lagging"));

      const status = await crossecute(["archive", "status", path]);
      expect(status).toMatchObject({ status: 0, stderr: "" });
      expect(JSON.parse(status.stdout)).toEqual({
        chainId: String(history.chainId), guard: history.guard, firstBlock: String(history.guardFromBlock),
        cursor: String(archive.cursor), segments: archive.segments.length,
        finalizedBlock: String(finalized), lag: String(finalized - archive.cursor!),
      });
      const alert = await crossecute(["archive", "status", path, "--max-lag", "3"]);
      expect(alert).toMatchObject({ status: 1, stdout: "" });
      expect(alert.stderr).toContain(`behind finalized block ${finalized}`);

      source.intercept = undefined;
      expect((await crossecute(["archive", "sync", path])).status).toBe(0);
      const done = await crossecute(["archive", "status", path, "--max-lag", "0"]);
      expect(done.status).toBe(0);
      expect(JSON.parse(done.stdout)).toMatchObject({ cursor: String(finalized), lag: "0" });
      // `status` reads and checks the archive and never adds to it.
      expect(Object.keys(await files(join(directory, "lagging"))).length).toBeGreaterThan(Object.keys(before).length);
      const settled = await files(join(directory, "lagging"));
      await crossecute(["archive", "status", path]);
      expect(await files(join(directory, "lagging"))).toEqual(settled);
    });

    it("archives only through the finalized block, and the next run takes what has since finalized", async () => {
      const path = await configFile("tail");
      await crossecute(["archive", "sync", path]);
      const before = (await archived(join(directory, "tail"))).archive.cursor!;
      const { root } = await history.publishMore();
      const head = await node.head();
      expect(await finalizedBlock()).toBeLessThan(head);

      const topic = toEventSelector(crossecuteGuardAbi.find((e) => e.type === "event" && e.name === "LeafPublished") as never);
      const roots = async () => (await archived(join(directory, "tail"))).logs.filter((l) => l.topics[0] === topic).map((l) => l.topics[1]);
      await crossecute(["archive", "sync", path]);
      expect(await roots()).not.toContain(root);
      expect((await archived(join(directory, "tail"))).archive.cursor).toBe(await finalizedBlock());

      await node.mine(2);
      const run = await crossecute(["archive", "sync", path]);
      expect(run.status).toBe(0);
      expect(await roots()).toContain(root);
      expect((await archived(join(directory, "tail"))).archive.cursor).toBeGreaterThan(before);
    });
  });

  describe("retrieval", () => {
    let shared: string;
    let sharedConfig: string;
    beforeAll(async () => {
      await node.mine(3);
      shared = await mkdtemp(join(tmpdir(), "crossecute-node-shared-"));
      sharedConfig = join(shared, "config.json");
      await writeFile(sharedConfig, JSON.stringify(config(join(shared, "archive"))));
      const proxy = await startProxy(node.url);
      try {
        const { status, stderr } = await crossecute(["archive", "sync", sharedConfig], { SOURCE_RPC_URL: proxy.url, RECEIVER_RPC_URL: undefined });
        expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
      } finally {
        await proxy.stop();
      }
    });
    afterAll(() => rm(shared, { recursive: true, force: true }));

    const leafArgs = (configPath: string, ...flags: string[]) => ["archive", "leaf", configPath, history.transmitter, history.root,
      history.leafHashes.first, "RECEIVER_RPC_URL", history.receiver, ...flags];
    const nestedApproval = (submitCalldata: Hex) => {
      const { args } = decodeFunctionData({ abi: signedReceiverAbi, data: submitCalldata });
      const [evidence] = args as unknown as [{ nestedApprovals: { childSafe: string; messageHash: Hex; approval: { signatures: Hex } }[] }];
      expect(evidence.nestedApprovals).toHaveLength(1);
      return evidence.nestedApprovals[0];
    };

    it("verifies the archive alone and against the chain", async () => {
      const finalized = await finalizedBlock();
      const alone = await crossecute(["archive", "verify", sharedConfig], { SOURCE_RPC_URL: undefined });
      expect(alone.status).toBe(0);
      expect(alone.stdout).toContain(`Verified through block ${(await archived(join(shared, "archive"))).archive.cursor}: 2 Safes, 1 registrations of 1 roots, 0 warnings.`);
      expect(alone.stdout).toContain("Not checked against the chain: set SOURCE_RPC_URL");

      const checked = await crossecute(["archive", "verify", sharedConfig]);
      expect(checked.status).toBe(0);
      expect(checked.stdout).toContain("Selections and publication hashes match the chain at that block.");
      expect(source.count("eth_call")).toBeGreaterThan(0);
      expect(finalized).toBeGreaterThanOrEqual((await archived(join(shared, "archive"))).archive.cursor!);
    });

    it("prints the selected graph and the updates after a receiver's head", async () => {
      const { v0, v1 } = history.graphs;
      const witness = JSON.parse((await crossecute(["archive", "witness", sharedConfig, history.safe])).stdout);
      expect(witness).toMatchObject({
        safe: history.safe, updateHead: v1.head, authorityHash: v1.authorityHash, graph: encodeAuthorityGraph(v1.graph),
      });
      expect(authorityGraphHash(history.chainId, v1.graph)).toBe(v1.authorityHash);

      const catchUp = JSON.parse((await crossecute(["archive", "catch-up", sharedConfig, history.safe, v0.head])).stdout);
      expect(catchUp).toMatchObject({ fromHead: v0.head, toHead: v1.head });
      expect(catchUp.updates).toHaveLength(1);
      expect(catchUp.updates[0]).toMatchObject({ updateHead: v1.head, previousUpdateHash: v0.head });
      expect(catchUp.submitCalldata).toMatch(/^0x/);
      const upToDate = JSON.parse((await crossecute(["archive", "catch-up", sharedConfig, history.safe, v1.head])).stdout);
      expect(upToDate.updates).toEqual([]);
    });

    it("recovers a leaf's delivery from the registration, with the approval cached at the registration's block", async () => {
      const { atRegistration, now } = history.approvals;
      expect(atRegistration.signatures).not.toBe(now.signatures);
      for (const version of ["v0", "v1"] as const) {
        await history.select(version);
        const run = await crossecute(leafArgs(sharedConfig));
        expect(run).toMatchObject({ status: 0, stderr: "" });
        const leaf = JSON.parse(run.stdout);
        expect(leaf).toMatchObject({ receiver: history.receiver, destinationChainId: String(history.chainId), nonce: "0" });
        expect(leaf.relayCalldata).toMatch(/^0x/);
        const approval = nestedApproval(leaf.submitCalldata);
        expect(approval).toMatchObject({ childSafe: history.child, messageHash: history.messageHash });
        expect(approval.approval.signatures).toBe(atRegistration.signatures);
      }

      // The chain's own approval is the later one, which only the graph after the change accepts.
      const finalized = await finalizedBlock();
      const live = new EvidenceSource(history.rpc, history.chainId, history.guard, finalized, history.guardFromBlock);
      const query = { transmitter: history.transmitter, root: history.root, leafHash: history.leafHashes.first };
      await expect(live.deliverableLeaf({ ...query, authority: history.graphs.v0.graph })).rejects.toThrow(InvalidSignedEvidence);
      const current = await live.deliverableLeaf({ ...query, authority: history.graphs.v1.graph });
      expect(current.evidence.nestedApprovals[0].approval.signatures).toBe(now.signatures);
    });

    it("reads a leaf's second proof and refuses a leaf nobody published", async () => {
      await history.select("v1");
      const second = await crossecute(leafArgs(sharedConfig).map((a) => a === history.leafHashes.first ? history.leafHashes.second : a));
      expect(JSON.parse(second.stdout)).toMatchObject({ nonce: "1" });
      const unknown = await crossecute(leafArgs(sharedConfig).map((a) => a === history.leafHashes.first ? `0x${"11".repeat(32)}` : a));
      expect(unknown.status).toBe(1);
      expect(unknown.stderr).toContain("no leaf");
    });

    it("answers --offline without asking the source chain, and leaf reads only the receiver", async () => {
      await history.select("v0");
      const online = JSON.parse((await crossecute(leafArgs(sharedConfig))).stdout);
      source.requests.length = 0;
      destination.requests.length = 0;

      const witness = await crossecute(["archive", "witness", sharedConfig, history.safe, "--offline"]);
      expect(JSON.parse(witness.stdout)).toMatchObject({ graph: encodeAuthorityGraph(history.graphs.v1.graph), checked: "archive only" });
      expect(witness.stderr).toContain("offline");
      const catchUp = await crossecute(["archive", "catch-up", sharedConfig, history.safe, history.graphs.v0.head, "--offline"]);
      expect(JSON.parse(catchUp.stdout).updates).toHaveLength(1);
      const leaf = await crossecute(leafArgs(sharedConfig, "--offline"));
      expect(leaf.status).toBe(0);
      const offline = JSON.parse(leaf.stdout);
      expect(offline).toMatchObject({ checked: "archive only", submitCalldata: online.submitCalldata });
      expect(offline).not.toHaveProperty("relayCalldata");

      expect(source.requests).toEqual([]);
      const methods = new Set(destination.requests.map((r) => r.method));
      expect([...methods].every((m) => m === "eth_call" || m === "eth_chainId")).toBe(true);
      expect(destination.requests.filter((r) => r.method === "eth_call").every((r) => r.params[0].to.toLowerCase() === history.receiver.toLowerCase())).toBe(true);
    });

    it("serves everything from a restored copy once the original is gone, then continues it", async () => {
      const restored = join(directory, "restored");
      await cp(join(shared, "archive"), restored, { recursive: true });
      const restoredConfig = join(directory, "restored.json");
      await writeFile(restoredConfig, JSON.stringify(config(restored)));
      await history.select("v0");

      expect((await crossecute(["archive", "verify", restoredConfig], { SOURCE_RPC_URL: undefined })).status).toBe(0);
      const leaf = await crossecute(leafArgs(restoredConfig, "--offline"), { SOURCE_RPC_URL: undefined });
      expect(leaf.status).toBe(0);
      expect(nestedApproval(JSON.parse(leaf.stdout).submitCalldata).approval.signatures).toBe(history.approvals.atRegistration.signatures);

      const { root } = await history.publishMore();
      await node.mine(2);
      const sync = await crossecute(["archive", "sync", restoredConfig]);
      expect(sync.status).toBe(0);
      const topic = toEventSelector(crossecuteGuardAbi.find((e) => e.type === "event" && e.name === "LeafPublished") as never);
      expect((await archived(restored)).logs.some((l) => l.topics[0] === topic && l.topics[1] === root)).toBe(true);
      expect((await crossecute(["archive", "verify", restoredConfig])).status).toBe(0);
    });

    it("notices a provider that silently drops the leaf logs when verifying, not when syncing", async () => {
      const leafTopic = toEventSelector(crossecuteGuardAbi.find((e) => e.type === "event" && e.name === "LeafPublished") as never);
      source.intercept = ({ method }) => method === "eth_getLogs" ? (logs: { topics: Hex[] }[]) => logs.filter((l) => l.topics[0] !== leafTopic) : undefined;
      const path = await configFile("dropped");
      expect((await crossecute(["archive", "sync", path])).status).toBe(0);
      const verify = await crossecute(["archive", "verify", path], { SOURCE_RPC_URL: undefined });
      expect(verify.status).toBe(1);
      expect(verify.stderr).toContain("holds no leaves of registered root");
    });
  });

  it("treats anvil's finalized tag as a fixed lag behind the head", async () => {
    await node.mine(5);
    const head = await node.head();
    const tag = async (name: string) =>
      BigInt((await node.rpc("eth_getBlockByNumber", [name, false]) as { number: string }).number);
    // `--slots-in-an-epoch 1`: safe is one block behind, finalized two.
    expect(await tag("safe")).toBe(head - 1n);
    expect(await tag("finalized")).toBe(head - 2n);
  });
});
