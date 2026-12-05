import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Address, type Hex, createWalletClient, encodeFunctionData, http, parseAbi, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type AuthorityGraph, AuthoritySource, loadAuthoritySubmission, parseSafeTxTypedData, planFromConfig, safeTxHashes,
  serializeAuthoritySignatures, serializeSafeTxFields, sourceAuthorityGuardAbi,
} from "../src/index.js";
import { authorityGraph } from "../src/scaffoldKinds.js";
import { runCli } from "./cli.js";
import { type Node, anvilAvailable, startAnvil } from "./node/anvil.js";
import { type History, OWNER_KEYS, PAYER, replayHistory } from "./node/history.js";
import { releaseMissing } from "./node/release.js";

const problem = !anvilAvailable() ? "anvil is not on PATH" : releaseMissing();
if (problem && process.env.CROSSECUTE_REQUIRE_NODE) throw new Error(`the node tests are required: ${problem}`);

const RPC_ENV = "AUTHORITY_NODE_RPC_URL";
const QUEUE = "https://api.safe.global/queue/api/v1/multisig-transactions";
const changeThreshold = parseAbi(["function changeThreshold(uint256 threshold)"]);
const [c1, c2] = [OWNER_KEYS.c1, OWNER_KEYS.c2].map((key) => privateKeyToAccount(key));

describe.skipIf(problem)("crossecute authority on a local node", () => {
  let node: Node, history: History, directory: string;
  const run = (args: string[]) => runCli(["authority", ...args], { [RPC_ENV]: node.url });

  beforeAll(async () => {
    node = await startAnvil();
    history = await replayHistory(node);
    directory = await mkdtemp(join(tmpdir(), "crossecute-authority-"));
  }, 120_000);
  afterAll(async () => {
    await node?.stop();
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  afterEach(() => vi.unstubAllGlobals());

  const selection = (safe: Address) => history.rpc.readContract({
    address: history.guard, abi: sourceAuthorityGuardAbi, functionName: "selection", args: [safe],
  });
  const nonce = (safe: Address) => history.rpc.readContract({
    address: safe, abi: parseAbi(["function nonce() view returns (uint256)"]), functionName: "nonce",
  });
  async function currentGraph(safe: Address): Promise<AuthorityGraph> {
    const { rpc, chainId, guard, guardFromBlock } = history;
    const source = new AuthoritySource(rpc, chainId, guard, await rpc.getBlockNumber({ cacheTime: 0 }), guardFromBlock);
    return source.witness(safe, await source.selection(safe));
  }

  /** A config that sets the child Safe's threshold, as an ownership change through the guard's MultiSendCallOnly. */
  async function thresholdConfig(threshold: bigint, overrides: object = {}) {
    const { child, chainId, guardFromBlock, multicall, multiSend } = history;
    const [node0] = (await currentGraph(child)).nodes;
    const newGraph: AuthorityGraph = { nodes: [{ position: zeroHash, record: { ...node0.record, threshold } }] };
    return {
      rpcEnv: RPC_ENV, chainId: chainId.toString(), safe: child, nonce: (await nonce(child)).toString(),
      guardFromBlock: guardFromBlock.toString(), multicall, newGraph: authorityGraph.write(newGraph, "newGraph"),
      action: {
        kind: "ownership", multiSend,
        mutations: [encodeFunctionData({ abi: changeThreshold, functionName: "changeThreshold", args: [threshold] })],
      },
      ...overrides,
    };
  }

  async function write(name: string, body: unknown) {
    const path = join(directory, name);
    await writeFile(path, typeof body === "string" ? body : JSON.stringify(body));
    return path;
  }

  async function send(stdout: string) {
    const call = JSON.parse(stdout) as { target: Address; value: string; data: Hex };
    expect(call.value).toBe("0");
    const wallet = createWalletClient({ account: privateKeyToAccount(PAYER), transport: http(node.url) });
    const hash = await wallet.sendTransaction({ chain: null, to: call.target, data: call.data });
    const receipt = await history.rpc.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe("success");
    return call;
  }

  /** Serves a Safe Queue transaction with the given owners' confirmations; RPC requests pass through. */
  function serveQueue(envelope: ReturnType<typeof parseSafeTxTypedData>, confirmations: { owner: Address; signature: Hex }[]) {
    const { safeTxHash } = safeTxHashes(envelope);
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, options?: RequestInit) => {
      if (!String(url).startsWith(QUEUE)) return real(url, options);
      expect(String(url)).toBe(`${QUEUE}/${safeTxHash}`);
      return Response.json({
        ...serializeSafeTxFields(envelope.tx), operation: envelope.tx.operation, chainId: envelope.chainId.toString(),
        safe: envelope.safe, safeTxHash, txHash: null, confirmations,
      });
    }));
  }

  let signed: string;
  it("plans, prepares with a signatures file, saves, resends and executes an ownership change", async () => {
    const config = await write("raise.json", await thresholdConfig(2n));
    const planned = await run(["plan", config]);
    expect(planned.status, planned.stderr).toBe(0);
    const envelope = parseSafeTxTypedData(planned.stdout);
    const { safeTxHash } = safeTxHashes(envelope);
    expect(planned.stderr).toContain(`safeTxHash:   ${safeTxHash}`);
    expect(envelope.tx.operation).toBe(1);

    signed = await write("raise-signatures.json", serializeAuthoritySignatures({
      version: "1", safeTxHash, signatures: await c1.sign({ hash: safeTxHash }), nestedApprovals: [],
    }));
    const saved = join(directory, "saved");
    const prepared = await run(["prepare", config, signed, "--save", saved]);
    expect(prepared.status, prepared.stderr).toBe(0);
    expect(prepared.stderr).toMatch(/^Saved the submission to .*\/submissions\/0x[0-9a-f]{64}\.json\.$/);

    const resent = await run(["resend", config, safeTxHash, saved]);
    expect(resent.status, resent.stderr).toBe(0);
    expect(resent.stdout).toBe(prepared.stdout);

    await send(resent.stdout);
    expect((await selection(history.child)).updateHead).toBe(safeTxHash);
    const record = await loadAuthoritySubmission(saved, { chainId: history.chainId, guard: history.guard, updateHead: safeTxHash });
    const [published] = await history.rpc.getLogs({
      address: history.guard, event: sourceAuthorityGuardAbi.find((e) => e.name === "AuthorityPublished")!,
      args: { updateHead: safeTxHash }, fromBlock: history.guardFromBlock, strict: true,
    });
    expect(published.args.submission).toBe(record.bytes);
  });

  it("refuses signatures for a transaction the config no longer plans, and another chain", async () => {
    const config = await write("stale.json", await thresholdConfig(2n));
    const stale = await run(["prepare", config, signed]);
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain("the Safe's selection or the config changed since signing");

    const other = await write("other-chain.json", await thresholdConfig(2n, { chainId: "1" }));
    expect((await run(["plan", other])).stderr).toBe(`${RPC_ENV} serves chain ${history.chainId}, not 1`);
  });

  it("prepares from Safe Queue confirmations and executes", async () => {
    const config = await thresholdConfig(1n);
    const { proposal, safeTxHash } = await planFromConfig(config, () => history.rpc);
    // The selected record now needs two of the child's EOA owners.
    serveQueue(proposal.envelope, await Promise.all([c2, c1].map(async (owner) => ({
      owner: owner.address, signature: await owner.sign({ hash: safeTxHash }),
    }))));
    const prepared = await run(["prepare", await write("lower.json", config), "--queue"]);
    expect(prepared.status, prepared.stderr).toBe(0);
    await send(prepared.stdout);
    expect((await selection(history.child)).updateHead).toBe(safeTxHash);
  });

  it("refuses Safe Queue alone when the quorum needs a nested Safe owner", async () => {
    const { safe, chainId, guardFromBlock, multicall } = history;
    const config = {
      rpcEnv: RPC_ENV, chainId: chainId.toString(), safe, nonce: (await nonce(safe)).toString(),
      guardFromBlock: guardFromBlock.toString(), multicall,
      newGraph: authorityGraph.write(await currentGraph(safe), "newGraph"), action: { kind: "select" },
    };
    const { proposal, safeTxHash } = await planFromConfig(config, () => history.rpc);
    const e1 = privateKeyToAccount(OWNER_KEYS.e1);
    serveQueue(proposal.envelope, [{ owner: e1.address, signature: await e1.sign({ hash: safeTxHash }) }]);
    const prepared = await run(["prepare", await write("adopt.json", config), "--queue"]);
    expect(prepared.status).toBe(1);
    expect(prepared.stderr).toBe(`Safe Queue holds 1 of the 2 EOA confirmations ${safe} needs; a nested Safe owner signs through a signatures file`);
  });
});
