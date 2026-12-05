import { mkdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Address, type PublicClient } from "viem";
import { planAuthorityCatchUp } from "./authorityRelay.js";
import { AuthoritySource } from "./authoritySource.js";
import { type Fields, field, list, omit, optional, pick, table } from "./codec.js";
import { parseMerklePackage } from "./merkle.js";
import { SCAFFOLD_INPUT_ENV, scaffoldFiles, scaffoldScript } from "./scaffoldClaim.js";
import { safeGuard, scaffoldProposal } from "./scaffoldDerive.js";
import { type AuthorityRelayInputEntry, type ScaffoldInput, type ScaffoldKind, DEFAULT_FEE_BUFFER_BPS, scaffoldScripts } from "./scaffoldInput.js";
import { relayFields, rpcEnv, scaffoldHeader, scaffoldKindFields } from "./scaffoldKinds.js";
import { sourceAuthorityGuardAbi } from "./signedAbi.js";

/** What `crossecute scaffold` reads from each chain. */
export type ScaffoldClient = Pick<PublicClient, "getChainId" | "readContract" | "getBalance" | "getLogs">;

const claimFields = {
  producerRepo: field.text, producerCommit: optional(field.text), producerSetup: optional(field.text), safeNetwork: field.text,
  sourceRpcEnv: rpcEnv, sourceBlock: field.uint, ...omit(scaffoldHeader, "chainId"),
};
const configRelay = table(pick(relayFields, "destinationRpcEnv", "destinationBlock", "transmitter", "receiver", "attributes"));

/** A kind's config: the claim fields and its input fields, with what the source chain supplies replaced. Read only. */
function kindConfig<K extends ScaffoldKind, F extends Fields>(kind: K, fields: F) {
  const config = table({ ...claimFields, ...fields });
  return { read: (v: unknown, at: string) => ({ kind, ...config.read(v, at) }) };
}
const configs = {
  "signed-send": kindConfig("signed-send", { ...scaffoldKindFields["signed-send"], feeBufferBps: optional(field.uint) }),
  /** The path of a Merkle package file. */
  "register-root": kindConfig("register-root", { ...scaffoldKindFields["register-root"], merkle: field.text }),
  "signed-bootstrap": kindConfig("signed-bootstrap", {
    ...omit(scaffoldKindFields["signed-bootstrap"], "authority"), feeBufferBps: optional(field.uint), guardFromBlock: field.uint,
  }),
  "authority-relay": kindConfig("authority-relay", {
    ...scaffoldKindFields["authority-relay"], relays: list(configRelay), guardFromBlock: field.uint,
  }),
};
type RelayConfig = ReturnType<typeof configRelay.read>;

/** The next update for one receiver, or null when it is current. */
async function relayEntry(
  r: RelayConfig, source: AuthoritySource, sourceRpc: ScaffoldClient, rpcFor: (env: string) => ScaffoldClient,
  safe: Address, nonce: bigint, log: (line: string) => void,
): Promise<AuthorityRelayInputEntry | null> {
  const { destinationRpcEnv, destinationBlock } = r;
  const receiverRpc = rpcFor(destinationRpcEnv);
  const plan = await planAuthorityCatchUp({
    source, sourceRpc, receiverRpc, destinationChainId: BigInt(await receiverRpc.getChainId()), destinationBlock,
    safe, nonce, transmitter: r.transmitter, receiver: r.receiver, attributes: r.attributes,
  });
  if (plan.status === "current") {
    log(`Receiver ${r.receiver} is current at ${plan.destination.updateHead}.`);
    return null;
  }
  log(`Receiver ${plan.receiver}: next of ${plan.updates.length} updates, head after delivery ${plan.expected.updateHead}.`);
  return {
    transmitter: plan.envelope.tx.to, destinationChainId: plan.destinationChainId, destinationBlock, destinationRpcEnv,
    receiver: plan.receiver, previousHead: plan.destination.updateHead, previousAuthorityHash: plan.destination.authorityHash,
    recipient: plan.recipient, submission: plan.update.bytes, attributes: plan.attributes,
  };
}

/**
 * `crossecute scaffold <kind> <config> <directory>`: builds the kind's input from the config and chain state
 * at `sourceBlock`, derives its Safe transaction, and writes `<directory>/input.json`,
 * `<directory>/attest.toml` and, for `signed-send` and `register-root`, `<directory>/unsigned-bundle.json`
 * into a directory that must not exist. `directory` is relative to `root`, the
 * producer repository's root, and the claim names the input by that relative path. Returns the files, or
 * null when every relayed receiver is already current.
 */
export async function scaffoldFromConfig(
  kindArg: string, config: unknown, directory: string, rpcFor: (env: string) => ScaffoldClient,
  { root = ".", log = console.log }: { root?: string; log?: (line: string) => void } = {},
) {
  if (!Object.hasOwn(scaffoldScripts, kindArg)) throw new Error(`unknown scaffold kind ${JSON.stringify(kindArg)}`);
  const c = configs[kindArg as ScaffoldKind].read(config, "config");
  const { sourceRpcEnv, sourceBlock } = c;
  const sourceRpc = rpcFor(sourceRpcEnv);
  const chainId = BigInt(await sourceRpc.getChainId());
  const header = { chainId, safe: c.safe, nonce: c.nonce, registry: c.registry };
  const inputPath = `${directory.replace(/\/+$/, "")}/input.json`;

  let input: ScaffoldInput;
  if (c.kind === "signed-send") {
    const { transmitter, destinationChainId, calls, attributes, feeBufferBps = DEFAULT_FEE_BUFFER_BPS } = c;
    input = { kind: c.kind, ...header, transmitter, destinationChainId, calls, attributes, feeBufferBps };
  } else if (c.kind === "register-root") {
    input = { kind: c.kind, ...header, transmitter: c.transmitter, merkle: parseMerklePackage(readFileSync(c.merkle, "utf8")) };
  } else {
    // The Safe's transaction guard is its source authority guard, where publications and selections live.
    const guard = await safeGuard(sourceRpc, header.safe, sourceBlock);
    const source = new AuthoritySource(sourceRpc, chainId, guard, sourceBlock, c.guardFromBlock);
    if (c.kind === "signed-bootstrap") {
      const selection = await sourceRpc.readContract({
        address: guard, abi: sourceAuthorityGuardAbi, functionName: "selection", args: [header.safe], blockNumber: sourceBlock,
      });
      const { transmitter, destinationChainId, setupCalls, attributes, feeBufferBps = DEFAULT_FEE_BUFFER_BPS } = c;
      input = {
        kind: c.kind, ...header, transmitter, destinationChainId, setupCalls, attributes, feeBufferBps,
        authority: await source.witness(header.safe, selection),
      };
    } else {
      const relays: AuthorityRelayInputEntry[] = [];
      for (const r of c.relays) {
        const entry = await relayEntry(r, source, sourceRpc, rpcFor, header.safe, header.nonce, log);
        if (entry) relays.push(entry);
      }
      if (!relays.length) return null;
      input = { kind: c.kind, ...header, ...(c.multicall !== undefined && { multicall: c.multicall }), relays };
    }
  }

  const proposal = await scaffoldProposal(sourceRpc, input, sourceBlock);
  const files = scaffoldFiles(proposal, {
    producerRepo: c.producerRepo, producerCommit: c.producerCommit, producerSetup: c.producerSetup,
    sourceRpcEnv, sourceBlock, safeNetwork: c.safeNetwork, inputPath,
  });
  const claimPath = join(directory, "attest.toml");
  const bundlePath = files.bundle === undefined ? undefined : join(directory, "unsigned-bundle.json");
  const target = join(root, directory);
  await mkdir(dirname(target), { recursive: true });
  await mkdir(target);
  try {
    await writeFile(join(root, inputPath), files.input, { flag: "wx" });
    await writeFile(join(root, claimPath), files.claim, { flag: "wx" });
    if (bundlePath) await writeFile(join(root, bundlePath), files.bundle!, { flag: "wx" });
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
  log(`Wrote ${[inputPath, claimPath, bundlePath].filter(Boolean).join(", ")}.`);
  log(`Safe transaction hash: ${files.safeTxHash}`);
  log("Run the producer locally, commit the input and claim, then set producer_commit in the claim:");
  log(`  ${SCAFFOLD_INPUT_ENV}=${inputPath} forge script ${scaffoldScript(c.kind)} --fork-url "$${sourceRpcEnv}" --fork-block-number ${sourceBlock}`);
  return { ...files, claimPath, bundlePath };
}
