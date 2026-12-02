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
import { parseDeliveryBundle, serializeDeliveryBundle } from "./bundle.js";
import { parseProducerPin } from "./forgeAttest.js";
import { attestPinned } from "./forgeAttestRunner.js";
import { address, bytesHex, uint, word } from "./json.js";
import { requirePlan, parsePlan } from "./plan.js";
import { SafeQueue, type SafeQueueSigner } from "./safeQueue.js";
import { requireSafeTx, parseSafeTxTypedData, safeTxHashes, serializeSafeTxFields } from "./safeTx.js";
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

async function signedQueue(command: string, draftPath: string, owners: string[]): Promise<void> {
  const draft = parseDeliveryBundle(readFileSync(draftPath, "utf8"));
  const queue = new SafeQueue({ apiKey: process.env.SAFE_API_KEY });
  if (command === "signed-export") {
    process.stdout.write(serializeDeliveryBundle(await queue.exportBundle(draft, owners.map((owner) => address(owner, "owner")))));
    return;
  }
  const [owner, ...flags] = owners;
  let attest: SafeQueueSigner["attest"] = null;
  if (!(flags.length === 1 && flags[0] === "--no-attest")) {
    const options = new Map<string, string>();
    for (let i = 0; i < flags.length; i += 2) {
      const [name, value] = [flags[i], flags[i + 1]];
      if (!["--attest", "--producer"].includes(name) || !value || options.has(name)) throw new Error(usage);
      options.set(name, value);
    }
    const config = options.get("--attest");
    const pin = options.get("--producer");
    if (!config || !pin) throw new Error(usage);
    const producer = parseProducerPin(pin);
    attest = { producer, run: () => attestPinned(config, producer) };
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error("signing requires an interactive terminal");
  const signer: SafeQueueSigner = {
    address: address(owner, "owner"),
    attest,
    async acknowledge(notice, verifiedDraft, producer) {
      const prompt = createInterface({ input: process.stdin, output: process.stderr });
      try {
        console.error(`Safe ${verifiedDraft.safe} on chain ${verifiedDraft.homeChainId}`);
        console.error(`Safe transaction ${verifiedDraft.safeTxHash}`);
        console.error(producer
          ? `Forge Attest reproduced it from ${producer.repo} at ${producer.commit}`
          : "Not attested: signing with --no-attest");
        console.error(`Review the destination calls in ${draftPath} before signing.\n\n${notice}\n`);
        return await prompt.question("Type I AGREE to continue with signing: ") === "I AGREE";
      } finally {
        prompt.close();
      }
    },
    signTypedData: signWithLedger,
  };
  const hash = command === "signed-propose" ? await queue.propose(draft, signer) : await queue.confirm(draft, signer);
  console.log(hash);
}

function check(planPath: string, safeTxPath?: string, expectedSafeTxHash?: string): void {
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

async function scaffold(kind: string, configPath: string, directory: string): Promise<void> {
  await scaffoldFromConfig(kind, readConfig(configPath), directory, rpcFor);
}

/** The client factory when the config's RPC variable is set, so a command can check the chain only if it can reach it. */
const rpcWhenSet = (config: unknown) => process.env[parseArchiveConfig(config).rpcEnv] ? rpcFor : undefined;

async function archive(action: string, [configPath, ...given]: string[]): Promise<void> {
  const config = readConfig(configPath);
  const offline = given.includes("--offline");
  const args = given.filter((arg) => arg !== "--offline");
  if (offline && !["witness", "catch-up", "leaf"].includes(action)) throw new Error(usage);
  const print = (result: object) => {
    if (offline) console.error("offline: checked against the archive only, not for currency");
    console.log(JSON.stringify(result, null, 2));
  };
  if (action === "sync" && !args.length) {
    await syncFromConfig(config, rpcFor);
  } else if (action === "verify" && !args.length) {
    await verifyFromConfig(config, rpcWhenSet(config));
  } else if (action === "status" && (!args.length || (args.length === 2 && args[0] === "--max-lag"))) {
    const maxLag = args.length ? uint(args[1], "--max-lag") : undefined;
    const rpc = rpcWhenSet(config);
    const status = await statusFromConfig(config, rpc, { maxLag });
    if (!rpc) console.error(`lag not checked: set ${parseArchiveConfig(config).rpcEnv} to check it`);
    print(status);
  } else if (action === "witness" && args.length === 1) {
    print(await witnessFromConfig(config, args[0], rpcFor, { offline }));
  } else if (action === "catch-up" && (args.length === 2 || args.length === 3)) {
    print(await catchUpFromConfig(config, args[0], args[1], args[2], rpcFor, { offline }));
  } else if (action === "leaf" && args.length === 5) {
    const [transmitter, root, leafHash, receiverRpcEnv, receiver] = args;
    print(await leafFromConfig(config, { transmitter, root, leafHash, receiverRpcEnv, receiver }, rpcFor, { offline }));
  } else {
    throw new Error(usage);
  }
}

async function main([command, path, ...args]: string[]): Promise<void> {
  if (!path) throw new Error(usage);
  if (command === "scaffold" && args.length === 2) return scaffold(path, args[0], args[1]);
  if (command === "archive" && args.length) return archive(path, args);
  if (command === "check" && args.length <= 1) return check(path, args[0]);
  if (command === "check" && args.length === 3 && args[1] === "--safe-tx-hash") return check(path, args[0], args[2]);
  if (["signed-propose", "signed-confirm", "signed-export"].includes(command)) return signedQueue(command, path, args);
  throw new Error(usage);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
