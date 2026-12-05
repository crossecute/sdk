#!/usr/bin/env node
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { createPublicClient, formatEther, http } from "viem";
import {
  catchUpFromConfig, leafFromConfig, parseArchiveConfig, statusFromConfig, syncFromConfig, verifyFromConfig, witnessFromConfig,
} from "./archiveConfig.js";
import {
  type AuthoritySignatures, describeAuthorityProposal, parseAuthoritySignatures, planFromConfig, prepareFromConfig, resendFromConfig,
  serializeCall,
} from "./authorityConfig.js";
import { parseDeliveryBundle, serializeDeliveryBundle } from "./bundle.js";
import { parseProducerPin } from "./forgeAttest.js";
import { attestPinned } from "./forgeAttestRunner.js";
import { address, bytesHex, uint, word } from "./json.js";
import { requirePlan, parsePlan } from "./plan.js";
import { SafeQueue, type SafeQueueSigner, type SafeTxSigner } from "./safeQueue.js";
import { requireSafeTx, parseSafeTxTypedData, safeTxHashes, serializeSafeTxFields, serializeSafeTxTypedData } from "./safeTx.js";
import { scaffoldFromConfig } from "./scaffoldConfig.js";

const usage = `usage: crossecute check <plan.json> [safe-tx.json [--safe-tx-hash <hash>]]
       crossecute signed-propose <unsigned-bundle.json> <owner> (--attest <attest.toml> --producer <repo>@<commit> | --no-attest)
       crossecute signed-confirm <unsigned-bundle.json> <owner> (--attest <attest.toml> --producer <repo>@<commit> | --no-attest)
       crossecute signed-export <unsigned-bundle.json> <owner> [<owner> ...]
       crossecute scaffold <signed-send|register-root|signed-bootstrap|authority-relay> <config.json> <new-directory>
       crossecute archive <sync|verify> <config.json>
       crossecute archive status <config.json> [--max-lag <blocks>]
       crossecute archive witness <config.json> <safe> [--offline]
       crossecute archive catch-up <config.json> <safe> <from-head> [<to-head>] [--offline]
       crossecute archive leaf <config.json> <transmitter> <root> <leaf-hash> <receiver-rpc-env> <receiver> [--offline]
       crossecute authority plan <config.json> [--propose <owner>]
       crossecute authority confirm <config.json> <owner>
       crossecute authority prepare <config.json> (<signatures.json> | --queue) [--save <directory>]
       crossecute authority resend <config.json> <update-head> <directory> [<signatures.json>]

check verifies a plain-mode plan and prints the Safe transaction hashes. With --safe-tx-hash it also
fails unless the transaction hashes to that value, such as a claim's attested expected_safe_tx_hash.
signed-propose and signed-confirm run Forge Attest on the claim (unless --no-attest), refuse unless it
reproduced the bundle from the --producer you typed, prompt for acknowledgment and sign with a Ledger via cast.
signed-export prints the bundle with confirmations for the specified destination quorum.
scaffold reads chain state at the config's sourceBlock and writes <new-directory>/input.json and
<new-directory>/attest.toml, a Forge Attest claim on the SDK's producer script for that kind, which
derives the Safe transaction from the input on the pinned fork. For signed-send and register-root it
also writes <new-directory>/unsigned-bundle.json for signed-propose. Run it from the ops repo's root.

archive sync copies the guard's finalized history, from the config's cursor onward, into the config's
directory. Run it again to continue. verify checks that the archive can recover every Safe's updates and
every registered root's leaves, and against the chain when the config's RPC variable is set. status prints
the archive's cursor, first block and segment count as JSON, and, when the RPC variable is set, the finalized
block and the lag in blocks behind it; with --max-lag it exits 1 when the lag is larger, and an archive
that holds no blocks lags by every finalized block since its first. status writes nothing. witness,
catch-up and leaf print JSON recovered from the archive and checked against the source chain; they send
nothing. With --offline they read the archive alone, without the source chain, and say so in their output:
the result is not checked for currency, and leaf then reads only the receiver and returns only the direct
submission.

authority plan reads the source chain at its latest block and prints the Safe typed data of the config's
authority update; with --propose it also signs it with a Ledger and proposes it to Safe Queue. confirm plans
again and adds a Ledger confirmation. prepare plans again, refuses unless the signatures sign that
transaction, checks them on the live Safe and simulates the staged execution, then prints the transaction
for the config's Multicall3. --queue reads EOA confirmations from Safe Queue instead of a file. With --save
it first saves the submission into <directory>. resend prepares a saved submission again. None of them
sends a transaction.

Set SAFE_API_KEY to authenticate requests to Safe Queue.`;

const run = promisify(execFile);

const signWithLedger: SafeQueueSigner["signTypedData"] = async ({ domain, message, ...rest }) => {
  const dir = await mkdtemp(join(tmpdir(), "crossecute-sign-"));
  const path = join(dir, "safe-tx.json");
  try {
    await writeFile(path, JSON.stringify({ ...rest, domain: { ...domain, chainId: domain.chainId.toString() },
      message: serializeSafeTxFields(message) }));
    const { stdout } = await run("cast", ["wallet", "sign", "--data", "--from-file", path, "--ledger"]);
    return bytesHex(stdout.trim(), "cast signature");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/**
 * Splits `args` into positionals and flags, refusing an unknown or repeated flag. Each of `valued` takes the
 * next argument as its value, whatever it looks like; each of `bare` takes none.
 */
function parseFlags(args: string[], valued: string[] = [], bare: string[] = []) {
  const positionals: string[] = [], values = new Map<string, string>(), present = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    if (present.has(arg) || (valued.includes(arg) ? i + 1 === args.length : !bare.includes(arg))) throw new Error(usage);
    present.add(arg);
    if (valued.includes(arg)) values.set(arg, args[++i]);
  }
  return { positionals, values, present };
}

const readDraft = (path: string) => parseDeliveryBundle(readFileSync(path, "utf8"));

function requireTerminal(): void {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error("signing requires an interactive terminal");
}

/** Prints `lines` and `notice` to stderr and returns whether the signer typed I AGREE. */
async function agree(lines: string[], notice: string): Promise<boolean> {
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    for (const line of lines) console.error(line);
    console.error(`\n${notice}\n`);
    return await prompt.question("Type I AGREE to continue with signing: ") === "I AGREE";
  } finally {
    prompt.close();
  }
}

async function signedExport(args: string[]): Promise<void> {
  const [draftPath, ...owners] = parseFlags(args).positionals;
  if (!owners.length) throw new Error(usage);
  const queue = new SafeQueue({ apiKey: process.env.SAFE_API_KEY });
  process.stdout.write(serializeDeliveryBundle(await queue.exportBundle(readDraft(draftPath), owners.map((owner) => address(owner, "owner")))));
}

async function signedSign(action: "propose" | "confirm", args: string[]): Promise<void> {
  const { positionals, values, present } = parseFlags(args, ["--attest", "--producer"], ["--no-attest"]);
  const [draftPath, owner, ...extra] = positionals;
  const config = values.get("--attest"), pin = values.get("--producer");
  const attested = config !== undefined && pin !== undefined;
  if (!owner || extra.length || (present.has("--no-attest") ? values.size > 0 : !attested)) throw new Error(usage);
  let attest: SafeQueueSigner["attest"] = null;
  if (attested) {
    const producer = parseProducerPin(pin);
    attest = { producer, run: () => attestPinned(config, producer) };
  }
  const draft = readDraft(draftPath);
  requireTerminal();
  const signer: SafeQueueSigner = {
    address: address(owner, "owner"),
    attest,
    acknowledge: (notice, verifiedDraft, producer) => agree([
      `Safe ${verifiedDraft.safe} on chain ${verifiedDraft.homeChainId}`,
      `Safe transaction ${verifiedDraft.safeTxHash}`,
      producer ? `Forge Attest reproduced it from ${producer.repo} at ${producer.commit}` : "Not attested: signing with --no-attest",
      `Review the destination calls in ${draftPath} before signing.`,
    ], notice),
    signTypedData: signWithLedger,
  };
  const queue = new SafeQueue({ apiKey: process.env.SAFE_API_KEY });
  console.log(await queue[action](draft, signer));
}

function check(args: string[]): void {
  const { positionals: [planPath, safeTxPath, ...extra], values } = parseFlags(args, ["--safe-tx-hash"]);
  const expectedSafeTxHash = values.get("--safe-tx-hash");
  if (!planPath || extra.length || (expectedSafeTxHash !== undefined && !safeTxPath)) throw new Error(usage);
  const plan = parsePlan(readFileSync(planPath, "utf8"));
  requirePlan(plan);
  console.log(
    `plan for Safe ${plan.owner} on chain ${plan.homeChainId}: ${plan.calls.length} call(s), ` +
      `fee ${formatEther(plan.fee)}, top-up ${formatEther(plan.calls[0].value)}`,
  );
  for (const b of plan.batches) {
    console.log(`  chain ${b.chainId}: ${b.bootstrap ? "bootstrap" : "message"} with ${b.calls.length} call(s) to ${b.receiver}`);
  }
  if (!safeTxPath) return;

  const envelope = parseSafeTxTypedData(readFileSync(safeTxPath, "utf8"));
  requireSafeTx(plan, envelope, expectedSafeTxHash === undefined ? undefined : word(expectedSafeTxHash, "--safe-tx-hash"));
  const { domainHash, messageHash, safeTxHash } = safeTxHashes(envelope);
  console.log(`Safe transaction at nonce ${envelope.tx.nonce}${envelope.tx.operation === 1 ? " through MultiSendCallOnly" : ""}`);
  console.log(`  domain hash:  ${domainHash}`);
  console.log(`  message hash: ${messageHash}`);
  console.log(`  safeTxHash:   ${safeTxHash}`);
}

const readConfig = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

function rpcFor(rpcEnv: string) {
  const url = process.env[rpcEnv];
  if (!url) throw new Error(`${rpcEnv} is required`);
  return createPublicClient({ transport: http(url) });
}

async function scaffold(args: string[]): Promise<void> {
  const [kind, configPath, directory, ...extra] = parseFlags(args).positionals;
  if (!directory || extra.length) throw new Error(usage);
  await scaffoldFromConfig(kind, readConfig(configPath), directory, rpcFor);
}

/** The client factory when the config's RPC variable is set, so a command can check the chain only if it can reach it. */
const rpcWhenSet = (config: unknown) => process.env[parseArchiveConfig(config).rpcEnv] ? rpcFor : undefined;

async function archive(args: string[]): Promise<void> {
  const { positionals: [action, configPath, ...rest], values, present } = parseFlags(args, ["--max-lag"], ["--offline"]);
  if (!configPath) throw new Error(usage);
  const offline = present.has("--offline");
  const maxLag = values.get("--max-lag");
  if ((offline && !["witness", "catch-up", "leaf"].includes(action)) || (maxLag !== undefined && action !== "status")) {
    throw new Error(usage);
  }
  const config = readConfig(configPath);
  const print = (result: object) => {
    if (offline) console.error("offline: checked against the archive only, not for currency");
    console.log(JSON.stringify(result, null, 2));
  };
  if (action === "sync" && !rest.length) {
    await syncFromConfig(config, rpcFor);
  } else if (action === "verify" && !rest.length) {
    await verifyFromConfig(config, rpcWhenSet(config));
  } else if (action === "status" && !rest.length) {
    const rpc = rpcWhenSet(config);
    const status = await statusFromConfig(config, rpc, { maxLag: maxLag === undefined ? undefined : uint(maxLag, "--max-lag") });
    if (!rpc) console.error(`lag not checked: set ${parseArchiveConfig(config).rpcEnv} to check it`);
    print(status);
  } else if (action === "witness" && rest.length === 1) {
    print(await witnessFromConfig(config, rest[0], rpcFor, { offline }));
  } else if (action === "catch-up" && (rest.length === 2 || rest.length === 3)) {
    print(await catchUpFromConfig(config, rest[0], rest[1], rest[2], rpcFor, { offline }));
  } else if (action === "leaf" && rest.length === 5) {
    const [transmitter, root, leafHash, receiverRpcEnv, receiver] = rest;
    print(await leafFromConfig(config, { transmitter, root, leafHash, receiverRpcEnv, receiver }, rpcFor, { offline }));
  } else {
    throw new Error(usage);
  }
}

const readSignatures = (path: string): { signatures: AuthoritySignatures; at: string } =>
  ({ signatures: parseAuthoritySignatures(readFileSync(path, "utf8")), at: path });

async function authority(args: string[]): Promise<void> {
  const { positionals: [action, configPath, ...rest], values, present } = parseFlags(args, ["--propose", "--save"], ["--queue"]);
  const propose = values.get("--propose"), save = values.get("--save"), queued = present.has("--queue");
  const arity: Record<string, boolean> = {
    plan: !rest.length, confirm: rest.length === 1, prepare: rest.length === (queued ? 0 : 1), resend: rest.length === 2 || rest.length === 3,
  };
  if (!configPath || !Object.hasOwn(arity, action) || !arity[action] || (propose !== undefined && action !== "plan") ||
      ((save !== undefined || queued) && action !== "prepare")) {
    throw new Error(usage);
  }
  const signerAddress = action === "plan" ? propose : action === "confirm" ? rest[0] : undefined;
  if (signerAddress !== undefined) requireTerminal();
  const config = readConfig(configPath);
  const queue = () => new SafeQueue({ apiKey: process.env.SAFE_API_KEY });
  if (action === "plan" || action === "confirm") {
    const { proposal, source, config: parsed } = await planFromConfig(config, rpcFor);
    const facts = describeAuthorityProposal(proposal, parsed.action.kind, source.blockNumber);
    if (signerAddress === undefined) {
      for (const line of facts) console.error(line);
      console.log(serializeSafeTxTypedData(proposal.envelope).trimEnd());
      return;
    }
    const signer: SafeTxSigner = {
      address: address(signerAddress, "owner"),
      acknowledge: (notice) => agree([...facts, `Review the new graph in ${configPath} before signing.`], notice),
      signTypedData: signWithLedger,
    };
    console.log(action === "plan"
      ? await queue().proposeAuthority(proposal.envelope, signer)
      : await queue().confirmAuthority(proposal.envelope, signer));
  } else if (action === "prepare") {
    const from = queued ? { queue: queue() } : readSignatures(rest[0]);
    console.log(serializeCall(await prepareFromConfig(config, from, rpcFor, { save })));
  } else {
    const [updateHead, directory, livePath] = rest;
    console.log(serializeCall(await resendFromConfig(config, updateHead, directory, livePath === undefined ? undefined : readSignatures(livePath), rpcFor)));
  }
}

const commands: Record<string, (args: string[]) => void | Promise<void>> = {
  check,
  "signed-propose": (args) => signedSign("propose", args),
  "signed-confirm": (args) => signedSign("confirm", args),
  "signed-export": signedExport,
  scaffold,
  archive,
  authority,
};

async function main([command, ...args]: string[]): Promise<void> {
  if (!Object.hasOwn(commands, command ?? "")) throw new Error(usage);
  await commands[command](args);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
