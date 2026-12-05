import {
  type Abi, type Address, type Hex, type PublicClient, concat, createPublicClient, createWalletClient, defineChain,
  encodeDeployData, encodeFunctionData, getAddress, http, pad, parseAbi, toHex, zeroAddress, zeroHash,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  type AuthorityGraph, type AuthoritySubmissionRecord, type ExecutionLeaf, type SafeAuthorityRecord, type SignedSafeTx,
  AuthoritySource, authorityGraphHash, dispatchTree, encodeAuthorityGraph, encodeCalls, encodeEvm, encodeExecutionLeaf, executionLeafHash,
  planAuthorityProposal, prepareAuthorityExecution, publishLeavesCalldata, registerRootCalldata, safeMessageHash, safeTxHashes, signedDispatchTx,
  sourceAuthorityGuardAbi,
} from "../../src/index.js";
import { type Node } from "./anvil.js";
import { releaseContract, stubContract } from "./release.js";

/** Anvil's first account, which pays for every transaction. */
export const PAYER = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
/** Owner keys. Distinct and unremarkable: only their addresses matter. */
export const OWNER_KEYS = {
  c1: "0x0000000000000000000000000000000000000000000000000000000000000c01",
  c2: "0x0000000000000000000000000000000000000000000000000000000000000c02",
  c3: "0x0000000000000000000000000000000000000000000000000000000000000c03",
  e1: "0x0000000000000000000000000000000000000000000000000000000000000e01",
} as const;

const safeAbi = parseAbi([
  "function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function nonce() view returns (uint256)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool success)",
  "function setGuard(address guard)",
  "function setModuleGuard(address moduleGuard)",
  "function changeThreshold(uint256 threshold)",
]);
const factoryAbi = parseAbi([
  "function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
  "event ProxyCreation(address indexed proxy, address singleton)",
]);
const signMessageAbi = parseAbi(["function signMessage(bytes data)"]);
const multiSendAbi = parseAbi(["function multiSend(bytes transactions) payable"]);

const byAddress = (a: Address, b: Address) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);

/**
 * A node holding a signed-mode history of the release guard (protocol 0.5.1) and Safe 1.5.0: a child Safe `c`
 * of three EOA owners and a parent `p` owned by an EOA and `c`. Every step is its own transaction and block.
 * See `replayHistory` for the order.
 */
export async function replayHistory(node: Node): Promise<History> {
  const chainId = BigInt(node.chainId);
  const chain = defineChain({
    id: node.chainId, name: "anvil", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [node.url] } },
  });
  const payer = privateKeyToAccount(PAYER);
  const pub: PublicClient = createPublicClient({ chain, transport: http(node.url), pollingInterval: 25 });
  const wallet = createWalletClient({ account: payer, chain, transport: http(node.url) });
  const owners = Object.fromEntries(Object.entries(OWNER_KEYS).map(([name, key]) => [name, privateKeyToAccount(key)])) as
    Record<keyof typeof OWNER_KEYS, ReturnType<typeof privateKeyToAccount>>;
  const keyOf = new Map(Object.values(owners).map((a) => [a.address.toLowerCase(), a]));

  async function send(to: Address | undefined, data: Hex) {
    const hash = await wallet.sendTransaction({ chain, account: payer, to, data });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`transaction ${hash} reverted`);
    return receipt;
  }
  async function deploy(code: Hex, abi: Abi = [], args: readonly unknown[] = []) {
    const receipt = await send(undefined, abi.length ? encodeDeployData({ abi, bytecode: code, args }) : code);
    return { address: getAddress(receipt.contractAddress!), blockNumber: receipt.blockNumber };
  }
  const deployLibrary = async (code: Hex) => (await deploy(code)).address;
  const release = async (name: string) => {
    const built = await releaseContract(name, deployLibrary);
    return { abi: built.abi, deploy: (args: readonly unknown[] = []) => deploy(built.code, built.abi, args) };
  };

  // Infrastructure: the release's Safe 1.5.0 contracts and guard, and the stubs for what a transmitter and a
  // receiver answer.
  const singleton = (await (await release("Safe")).deploy()).address;
  const factory = (await (await release("SafeProxyFactory")).deploy()).address;
  const handler = (await (await release("CompatibilityFallbackHandler")).deploy()).address;
  const multiSend = (await (await release("MultiSendCallOnly")).deploy()).address;
  const signMessageLib = (await (await release("SignMessageLib")).deploy()).address;
  const allowPolicy = (await (await release("AllowPolicy")).deploy()).address;
  const guardRelease = await release("CrossecuteGuard");
  const guardAbi = guardRelease.abi;
  const guardDeployment = await guardRelease.deploy([
    { multiSendCallOnly: multiSend, signMessageLib, singleton, singletonL2: zeroAddress, fallbackHandler: handler },
  ]);
  const guard = guardDeployment.address;
  const guardFromBlock = guardDeployment.blockNumber;
  const multicallStub = stubContract("NodeAggregate3");
  const multicall = (await deploy(multicallStub.code)).address;

  const read = <T>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = [], blockNumber?: bigint) =>
    pub.readContract({ address, abi, functionName, args, blockNumber }) as Promise<T>;
  const ownersOf = (safe: Address) => read<readonly Address[]>(safe, safeAbi, "getOwners");
  const thresholdOf = (safe: Address) => read<bigint>(safe, safeAbi, "getThreshold");
  const nonceOf = (safe: Address) => read<bigint>(safe, safeAbi, "nonce");
  const selectionOf = (safe: Address, blockNumber?: bigint) =>
    read<{ updateHead: Hex; authorityHash: Hex }>(guard, sourceAuthorityGuardAbi, "selection", [safe], blockNumber);

  async function newSafe(safeOwners: readonly Address[], threshold: bigint, salt: bigint) {
    const initializer = encodeFunctionData({
      abi: safeAbi, functionName: "setup",
      args: [safeOwners, threshold, zeroAddress, "0x", handler, zeroAddress, 0n, zeroAddress],
    });
    const receipt = await send(factory, encodeFunctionData({
      abi: factoryAbi, functionName: "createProxyWithNonce", args: [singleton, initializer, salt],
    }));
    const [created] = receipt.logs.filter((l) => l.address.toLowerCase() === factory.toLowerCase());
    return getAddress(`0x${created.topics[1]!.slice(26)}`);
  }

  /**
   * A signature blob for `safe`: the first `threshold` owners in `getOwners()` order, sorted by address. An EOA
   * owner signs `digest`. A Safe owner signs it inline in its own message domain, or, in `cached`, signs with an
   * empty payload that its `signMessage` approval, executed earlier, stands for.
   */
  async function sign(safe: Address, digest: Hex, cached: ReadonlySet<Address> = new Set()): Promise<Hex> {
    const threshold = Number(await thresholdOf(safe));
    const signers = [...(await ownersOf(safe)).slice(0, threshold)].sort(byAddress);
    const fixed: Hex[] = [], dynamic: Hex[] = [];
    let tail = 0;
    for (const owner of signers) {
      const account = keyOf.get(owner.toLowerCase());
      if (account) {
        fixed.push(await account.sign({ hash: digest }));
        continue;
      }
      const payload = cached.has(owner) ? "0x" as Hex : await sign(owner, safeMessageHash(chainId, owner, digest));
      fixed.push(concat([pad(owner), toHex(threshold * 65 + tail, { size: 32 }), "0x00"]));
      const entry = concat([toHex((payload.length - 2) / 2, { size: 32 }), payload]);
      dynamic.push(entry);
      tail += (entry.length - 2) / 2;
    }
    return concat([...fixed, ...dynamic]);
  }

  const execution = (safe: Address, tx: ReturnType<typeof signedDispatchTx>["tx"], signatures: Hex) => send(safe, encodeFunctionData({
    abi: safeAbi, functionName: "execTransaction",
    args: [tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, signatures],
  }));

  /** A Safe transaction signed by `safe`'s own owners at its next nonce. */
  async function exec(safe: Address, to: Address, data: Hex, operation: 0 | 1 = 0) {
    const { tx } = signedDispatchTx(chainId, safe, to, await nonceOf(safe), data);
    tx.operation = operation;
    const { safeTxHash } = safeTxHashes({ chainId, safe, tx });
    return execution(safe, tx, await sign(safe, safeTxHash));
  }

  const multiSendOf = (calls: { to: Address; data: Hex }[]) => {
    const packed = concat(calls.map(({ to, data }) => concat([
      "0x00", to.toLowerCase() as Hex, toHex(0n, { size: 32 }), toHex((data.length - 2) / 2, { size: 32 }), data,
    ])));
    return encodeFunctionData({ abi: multiSendAbi, functionName: "multiSend", args: [packed] });
  };

  async function liveGraph(root: Address): Promise<AuthorityGraph> {
    const nodes: AuthorityGraph["nodes"][number][] = [];
    const seen = new Set<string>();
    async function visit(safe: Address) {
      if (seen.has(safe.toLowerCase())) return;
      seen.add(safe.toLowerCase());
      const listed = await ownersOf(safe);
      const record: SafeAuthorityRecord = {
        safe, threshold: await thresholdOf(safe),
        owners: await Promise.all(listed.map(async (owner) => ({
          owner, kind: ((await pub.getCode({ address: owner })) ?? "0x") === "0x" ? 0 as const : 1 as const,
        }))),
      };
      nodes.push({ record, position: nodes.length ? (await selectionOf(safe)).updateHead : zeroHash });
      for (const { owner, kind } of record.owners) if (kind === 1) await visit(owner);
    }
    await visit(root);
    return { nodes };
  }

  /** What the SDK offered to save for each prepared update, in order. Activations publish no submission. */
  const submissions: AuthoritySubmissionRecord[] = [];

  /** The guard's authority operations, prepared by the SDK against the node's current state and run through `multicall`. */
  async function authority(
    safe: Address, newGraph: AuthorityGraph,
    action: Parameters<typeof planAuthorityProposal>[1]["action"],
  ) {
    const source = new AuthoritySource(pub, chainId, guard, await pub.getBlockNumber({ cacheTime: 0 }), guardFromBlock);
    const proposal = await planAuthorityProposal(source, { safe, nonce: await nonceOf(safe), newGraph, action });
    const { safeTxHash } = safeTxHashes(proposal.envelope);
    const call = await prepareAuthorityExecution({
      rpc: pub, proposal, multicall, portableSignatures: await sign(safe, safeTxHash),
      collectLiveSignatures: async () => { throw new Error("the portable signatures were rejected by the live Safe"); },
      saveSubmission: async (record) => { submissions.push(record); },
    });
    return send(call.target, call.data);
  }

  async function activate(safe: Address) {
    const configure = { target: zeroAddress, selector: "0x00000000", operation: 0, policy: allowPolicy, data: "0x" } as const;
    const configurations = [
      configure,
      { target: multiSend, selector: encodeFunctionData({ abi: multiSendAbi, functionName: "multiSend", args: ["0x"] }).slice(0, 10),
        operation: 1, policy: allowPolicy, data: "0x" },
      { target: signMessageLib, selector: encodeFunctionData({ abi: signMessageAbi, functionName: "signMessage", args: ["0x"] }).slice(0, 10),
        operation: 1, policy: allowPolicy, data: "0x" },
    ] as const;
    const install = multiSendOf([
      { to: guard, data: encodeFunctionData({ abi: guardAbi, functionName: "configureImmediately", args: [configurations] }) },
      { to: safe, data: encodeFunctionData({ abi: safeAbi, functionName: "setGuard", args: [guard] }) },
    ]);
    await exec(safe, multiSend, install, 1);
    await exec(safe, safe, encodeFunctionData({ abi: safeAbi, functionName: "setModuleGuard", args: [guard] }));
    const graph = await liveGraph(safe);
    const receipt = await authority(safe, graph, { kind: "activate" });
    return { graph, blockNumber: receipt.blockNumber };
  }

  // The history. `c` has three EOA owners at threshold 2, and `p` is owned by `c` and an EOA at threshold 2.
  const c = await newSafe([owners.c1.address, owners.c2.address, owners.c3.address], 2n, 1n);
  const p = await newSafe([owners.e1.address, c], 2n, 2n);
  const transmitterStub = stubContract("NodeTransmitter");
  const transmitter = (await deploy(transmitterStub.code, transmitterStub.abi, [p])).address;
  const receiverStub = stubContract("NodeReceiver");
  const receiver = (await deploy(receiverStub.code, receiverStub.abi, [guard, transmitter])).address;

  // 1. Both Safes install the guard and activate authority, the child first.
  const activatedC = await activate(c);
  const activatedP = await activate(p);
  const activationHead = (await selectionOf(p)).updateHead;
  const activation = { graph: activatedP.graph, head: activationHead, authorityHash: authorityGraphHash(chainId, activatedP.graph) };

  // 2. Three leaves are published, one of them not an execution leaf.
  const destination = encodeEvm(chainId, receiver);
  const leaf = (nonce: bigint): ExecutionLeaf => ({
    destination, nonce, validAfter: 0n, deadline: 4_102_444_800n, attributes: [],
    calls: encodeCalls([{ target: zeroAddress, value: 0n, data: "0x" }]),
  });
  const leaves = [encodeExecutionLeaf(leaf(0n)), "0xdeadbeef" as Hex, encodeExecutionLeaf(leaf(1n))];
  const leafHashes = { first: executionLeafHash(leaf(0n)), second: executionLeafHash(leaf(1n)) };
  const { root } = dispatchTree(leaves);
  const publication = await send(guard, publishLeavesCalldata(leaves));
  if (!await read<boolean>(guard, guardAbi, "isPublished", [root])) throw new Error("the guard did not publish the SDK's root");

  // Empty blocks, so some stretches of the history hold no guard log.
  await node.mine(5);

  // 3. `c` approves the registration by `signMessage`, then `p` registers the root with `c`'s empty signature.
  const registration = signedDispatchTx(chainId, p, transmitter, await nonceOf(p), registerRootCalldata(root));
  const { safeTxHash: registrationDigest } = safeTxHashes(registration);
  const messageHash = safeMessageHash(chainId, c, registrationDigest);
  const approve = () => exec(
    c, signMessageLib, encodeFunctionData({ abi: signMessageAbi, functionName: "signMessage", args: [registrationDigest] }), 1,
  );
  const approved = await approve();
  const registered = await execution(p, registration.tx, await sign(p, registrationDigest, new Set([c])));
  const approvalOf = (blockNumber?: bigint) =>
    read<SignedSafeTx>(guard, guardAbi, "getApproval", [c, messageHash], blockNumber);
  const approvalAtRegistration = await approvalOf(registered.blockNumber);

  await node.mine(3);

  // 4. `c` lowers its threshold to one and `p` adopts the change.
  const [{ record: cRecord }] = (await liveGraph(c)).nodes;
  const changed = await authority(c, { nodes: [{ record: { ...cRecord, threshold: 1n }, position: zeroHash }] }, {
    kind: "ownership", multiSend, mutations: [encodeFunctionData({ abi: safeAbi, functionName: "changeThreshold", args: [1n] })],
  });
  const adoptedGraph = await liveGraph(p);
  const adopted = await authority(p, adoptedGraph, { kind: "select" });
  const adoption = { graph: adoptedGraph, head: (await selectionOf(p)).updateHead, authorityHash: authorityGraphHash(chainId, adoptedGraph) };

  // 5. `c` approves the same message again, now with one signature, which replaces the cached approval.
  const reapproved = await approve();
  const approvalNow = await approvalOf();

  const receiverAbi = stubContract("NodeReceiver").abi;
  /** Makes the receiver stand for one of the graphs `p` selected. */
  const select = (version: "v0" | "v1") => {
    const { head, authorityHash, graph } = version === "v0" ? activation : adoption;
    return send(receiver, encodeFunctionData({
      abi: receiverAbi, functionName: "select", args: [head, authorityHash, encodeAuthorityGraph(graph)],
    }));
  };
  await select("v1");

  /** Publishes one more leaf, so a test can extend the history past an archive's cursor. */
  async function publishMore() {
    const more = [encodeExecutionLeaf(leaf(2n))];
    const receipt = await send(guard, publishLeavesCalldata(more));
    return { root: dispatchTree(more).root, blockNumber: receipt.blockNumber };
  }

  return {
    chainId, rpc: pub, guard, guardFromBlock, multicall, multiSend, safe: p, child: c, transmitter, receiver, root, leaves, leafHashes,
    registrationDigest, messageHash,
    graphs: { v0: activation, v1: adoption },
    approvals: { atRegistration: approvalAtRegistration, now: approvalNow },
    blocks: {
      activatedChild: activatedC.blockNumber, activatedSafe: activatedP.blockNumber, published: publication.blockNumber,
      approved: approved.blockNumber, registered: registered.blockNumber, changed: changed.blockNumber,
      adopted: adopted.blockNumber, reapproved: reapproved.blockNumber,
    },
    submissions, select, publishMore,
  };
}

type SelectedGraph = { graph: AuthorityGraph; head: Hex; authorityHash: Hex };
export type History = {
  chainId: bigint;
  rpc: PublicClient;
  guard: Address;
  /** The block the guard was deployed in, before its first log. */
  guardFromBlock: bigint;
  /** The `aggregate3` executor authority updates run through, and the guard's pinned MultiSendCallOnly. */
  multicall: Address;
  multiSend: Address;
  /** Safe `p` and its owner `c`. */
  safe: Address;
  child: Address;
  /** The stub that `p` owns, which holds the registration. */
  transmitter: Address;
  /** The stub the leaves are addressed to. `select` sets the graph it stands for. */
  receiver: Address;
  root: Hex;
  leaves: readonly Hex[];
  leafHashes: { first: Hex; second: Hex };
  registrationDigest: Hex;
  /** The hash `c`'s approval of the registration is cached under. */
  messageHash: Hex;
  /** What `p` selected at activation and after adopting `c`'s threshold change. */
  graphs: { v0: SelectedGraph; v1: SelectedGraph };
  approvals: {
    /** `c`'s approval as the guard held it at the registration's block: two signatures. */
    atRegistration: SignedSafeTx;
    /** What replaced it afterwards: one signature, valid only under `graphs.v1`. */
    now: SignedSafeTx;
  };
  blocks: Record<"activatedChild" | "activatedSafe" | "published" | "approved" | "registered" | "changed" | "adopted" | "reapproved", bigint>;
  /** The records `prepareAuthorityExecution` offered for the updates at `blocks.changed` and `blocks.adopted`. */
  submissions: readonly AuthoritySubmissionRecord[];
  select(version: "v0" | "v1"): Promise<unknown>;
  publishMore(): Promise<{ root: Hex; blockNumber: bigint }>;
};
