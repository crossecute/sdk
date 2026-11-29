import { mkdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Address, type Hex, type PublicClient } from "viem";
import { AuthoritySource, planAuthorityCatchUp } from "./authority.js";
import { address, array, bytesHex, object, text, uint } from "./json.js";
import { parseMerklePackage } from "./merkle.js";
import {
  type AuthorityRelayInputEntry, type ScaffoldInput, type ScaffoldKind, DEFAULT_FEE_BUFFER_BPS, SCAFFOLD_INPUT_ENV, rpcEnvName, safeGuard,
  scaffoldFiles, scaffoldProposal, scaffoldScript, scaffoldScripts,
} from "./scaffold.js";
import { sourceAuthorityGuardAbi } from "./signedAbi.js";

/** What `crossecute scaffold` reads from each chain. */
export type ScaffoldClient = Pick<PublicClient, "getChainId" | "readContract" | "getBalance" | "getLogs" | "getTransaction">;

const claimKeys = ["producerRepo", "safeNetwork", "sourceRpcEnv", "sourceBlock", "safe", "nonce", "registry"];
const claimOptional = ["producerCommit", "producerSetup"];
const kindKeys: Record<ScaffoldKind, { required: string[]; optional: string[] }> = {
  "signed-send": { required: ["transmitter", "destinationChainId", "calls", "attributes"], optional: ["feeBufferBps"] },
  "register-root": { required: ["transmitter", "merkle"], optional: [] },
  "signed-bootstrap": {
    required: ["transmitter", "destinationChainId", "setupCalls", "attributes", "guardFromBlock"], optional: ["feeBufferBps"],
  },
  "authority-relay": { required: ["guardFromBlock", "relays"], optional: ["multicall"] },
};

function callsFrom(v: unknown, at: string) {
  return array(v, at).map((c, i) => {
    const o = object(c, ["target", "value", "data"], `${at}[${i}]`);
    return { target: address(o.target, `${at}[${i}].target`), value: uint(o.value, `${at}[${i}].value`), data: bytesHex(o.data, `${at}[${i}].data`) };
  });
}
const bytesFrom = (v: unknown, at: string): Hex[] => array(v, at).map((b, i) => bytesHex(b, `${at}[${i}]`));

/** The next update for one receiver, or null when it is current. */
async function relayEntry(
  raw: unknown, at: string, source: AuthoritySource, sourceRpc: ScaffoldClient, rpcFor: (env: string) => ScaffoldClient,
  safe: Address, nonce: bigint, log: (line: string) => void,
): Promise<AuthorityRelayInputEntry | null> {
  const r = object(raw, ["destinationRpcEnv", "destinationBlock", "transmitter", "receiver", "attributes"], at);
  const destinationRpcEnv = rpcEnvName(text(r.destinationRpcEnv, `${at}.destinationRpcEnv`), `${at}.destinationRpcEnv`);
  const receiverRpc = rpcFor(destinationRpcEnv);
  const destinationBlock = uint(r.destinationBlock, `${at}.destinationBlock`);
  const plan = await planAuthorityCatchUp({
    source, sourceRpc, receiverRpc, destinationChainId: BigInt(await receiverRpc.getChainId()), destinationBlock,
    safe, nonce, transmitter: address(r.transmitter, `${at}.transmitter`), receiver: address(r.receiver, `${at}.receiver`),
    attributes: bytesFrom(r.attributes, `${at}.attributes`),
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
  const kind = kindArg as ScaffoldKind;
  const keys = kindKeys[kind];
  const c = object(config, [...claimKeys, ...keys.required], "config", [...claimOptional, ...keys.optional]);
  const sourceRpcEnv = rpcEnvName(text(c.sourceRpcEnv, "sourceRpcEnv"), "sourceRpcEnv");
  const sourceBlock = uint(c.sourceBlock, "sourceBlock");
  const sourceRpc = rpcFor(sourceRpcEnv);
  const chainId = BigInt(await sourceRpc.getChainId());
  const header = { chainId, safe: address(c.safe, "safe"), nonce: uint(c.nonce, "nonce"), registry: address(c.registry, "registry") };
  const feeBufferBps = c.feeBufferBps === undefined ? DEFAULT_FEE_BUFFER_BPS : uint(c.feeBufferBps, "feeBufferBps");
  const inputPath = `${directory.replace(/\/+$/, "")}/input.json`;

  let input: ScaffoldInput;
  if (kind === "signed-send") {
    input = {
      kind, ...header, transmitter: address(c.transmitter, "transmitter"),
      destinationChainId: uint(c.destinationChainId, "destinationChainId"), calls: callsFrom(c.calls, "calls"),
      attributes: bytesFrom(c.attributes, "attributes"), feeBufferBps,
    };
  } else if (kind === "register-root") {
    input = {
      kind, ...header, transmitter: address(c.transmitter, "transmitter"),
      merkle: parseMerklePackage(readFileSync(text(c.merkle, "merkle"), "utf8")),
    };
  } else {
    // The Safe's transaction guard is its source authority guard, where publications and selections live.
    const guard = await safeGuard(sourceRpc, header.safe, sourceBlock);
    const source = new AuthoritySource(sourceRpc, chainId, guard, sourceBlock, uint(c.guardFromBlock, "guardFromBlock"));
    if (kind === "signed-bootstrap") {
      const selection = await sourceRpc.readContract({
        address: guard, abi: sourceAuthorityGuardAbi, functionName: "selection", args: [header.safe], blockNumber: sourceBlock,
      });
      input = {
        kind, ...header, transmitter: address(c.transmitter, "transmitter"),
        destinationChainId: uint(c.destinationChainId, "destinationChainId"), setupCalls: callsFrom(c.setupCalls, "setupCalls"),
        attributes: bytesFrom(c.attributes, "attributes"), feeBufferBps, authority: await source.witness(header.safe, selection),
      };
    } else {
      const relays: AuthorityRelayInputEntry[] = [];
      for (const [i, raw] of array(c.relays, "relays").entries()) {
        const entry = await relayEntry(raw, `relays[${i}]`, source, sourceRpc, rpcFor, header.safe, header.nonce, log);
        if (entry) relays.push(entry);
      }
      if (!relays.length) return null;
      input = { kind, ...header, ...(c.multicall !== undefined && { multicall: address(c.multicall, "multicall") }), relays };
    }
  }

  const proposal = await scaffoldProposal(sourceRpc, input, sourceBlock);
  const files = scaffoldFiles(proposal, {
    producerRepo: text(c.producerRepo, "producerRepo"),
    producerCommit: c.producerCommit === undefined ? undefined : text(c.producerCommit, "producerCommit"),
    producerSetup: c.producerSetup === undefined ? undefined : text(c.producerSetup, "producerSetup"),
    sourceRpcEnv, sourceBlock, safeNetwork: text(c.safeNetwork, "safeNetwork"), inputPath,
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
  log(`  ${SCAFFOLD_INPUT_ENV}=${inputPath} forge script ${scaffoldScript(kind)} --fork-url "$${sourceRpcEnv}" --fork-block-number ${sourceBlock}`);
  return { ...files, claimPath, bundlePath };
}
