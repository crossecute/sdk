import { type DeliveryBundle } from "./bundle.js";
import { address, array, uint, word } from "./json.js";
import { safeTxHashes } from "./safeTx.js";

/** Forge Attest v1.4.1, which the CLI runs. scripts/check-forge-attest.sh reads both values from here. */
export const FORGE_ATTEST_REPO = "https://github.com/crossecute/forge-attest";
export const FORGE_ATTEST_COMMIT = "ac95bde3d0bf30530bf0140e63f69887bf663720";

/** A producer repository and full commit, as `attest.toml` and a verdict name them. */
export type AttestedProducer = { repo: string; commit: string };

/** A full producer commit as attest.sh accepts it: a SHA-1 or SHA-256 object name. */
export const commitPattern = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/** Parses the owner's `<repo>@<commit>` pin. The repo may itself contain `@`, so the last one splits. */
export function parseProducerPin(pin: string): AttestedProducer {
  const at = pin.lastIndexOf("@");
  const repo = pin.slice(0, at);
  const commit = pin.slice(at + 1);
  if (at <= 0 || !commitPattern.test(commit)) throw new Error("--producer must be <repo>@<full lowercase commit>");
  return { repo: text(repo, "--producer repo"), commit };
}

/**
 * Throws unless `attest.toml` names exactly the pinned producer. Mirrors attest.sh's line reader
 * (`toml_get`: first `key =` line anywhere, value between the first pair of double quotes), and
 * refuses a second line for either key so the two readers cannot pick different ones. Checked
 * before attest.sh runs, since attest.sh executes the producer's script.
 */
export function requireConfigProducer(config: string, expected: AttestedProducer): void {
  for (const [key, want] of [["producer_repo", expected.repo], ["producer_commit", expected.commit]]) {
    const lines = config.split(/\r?\n/).filter((line) => new RegExp(`^\\s*${key}\\s*=`).test(line));
    if (lines.length !== 1) throw new Error(`attest.toml must set ${key} exactly once, found ${lines.length}`);
    const value = /^[^=]*=\s*"([^"]*)"/.exec(lines[0])?.[1];
    if (value !== want) throw new Error(`attest.toml ${key} is ${JSON.stringify(value ?? lines[0])}, not the pinned ${want}`);
  }
}

function fields(value: unknown, at: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${at}: not an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, at: string): string {
  if (typeof value !== "string" || !/^[\x20-\x7e]+$/.test(value)) throw new Error(`${at}: not printable text`);
  return value;
}

/**
 * Throws unless a Forge Attest `--json` verdict attests the draft's Safe transaction from the expected
 * producer: the run attested, it names that repo and commit, exactly one claim derived the draft's
 * safeTxHash, and that claim names the draft's Safe, nonce and domain (and chain, in the multi-claim
 * layout, which records it). A flat verdict is its own single claim. The verdict is only as
 * trustworthy as the process that produced it: pass one from a run the caller started, never a file
 * someone supplied. `expected` comes from the signer, not from the config, since whoever writes the
 * config chooses the producer it names.
 */
export function requireAttestedBundle(verdict: unknown, draft: DeliveryBundle, expected: AttestedProducer): AttestedProducer {
  const root = fields(verdict, "verdict");
  if (root.attested !== true) {
    const failures = Array.isArray(root.failures) ? root.failures.filter((f) => typeof f === "string") : [];
    throw new Error(`Forge Attest did not attest${failures.length ? `: ${failures.join("; ")}` : ""}`);
  }
  const claims = root.claims === undefined ? [root] : array(root.claims, "verdict.claims");
  const matches = claims.filter((claim) => {
    const hash = fields(fields(claim, "claim").hashes, "claim.hashes").safe_tx;
    return typeof hash === "string" && hash.toLowerCase() === draft.safeTxHash;
  });
  if (matches.length !== 1) {
    throw new Error(`expected one Forge Attest claim for ${draft.safeTxHash}, found ${matches.length}`);
  }
  const claim = fields(matches[0], "claim");
  if (claim.attested !== true) throw new Error("the matching Forge Attest claim did not attest");
  const safe = fields(claim.safe, "claim.safe");
  if (address(safe.address, "claim.safe.address") !== draft.safe) throw new Error("Forge Attest claim names another Safe");
  if (uint(safe.nonce, "claim.safe.nonce") !== draft.evidence.signedSafeTx.safeTx.nonce) {
    throw new Error("Forge Attest claim names another Safe nonce");
  }
  if (claim !== root && uint(claim.chain_id, "claim.chain_id") !== draft.homeChainId) {
    throw new Error("Forge Attest claim is for another chain");
  }
  const { domainHash } = safeTxHashes({ chainId: draft.homeChainId, safe: draft.safe, tx: draft.evidence.signedSafeTx.safeTx });
  if (word(fields(claim.hashes, "claim.hashes").domain, "claim.hashes.domain") !== domainHash) {
    throw new Error("Forge Attest claim derived another Safe domain");
  }
  const producer = fields(root.producer, "verdict.producer");
  const repo = text(producer.repo, "verdict.producer.repo");
  const commit = text(producer.commit, "verdict.producer.commit");
  if (repo !== expected.repo || commit !== expected.commit) {
    throw new Error(`Forge Attest reproduced ${repo}@${commit}, not the pinned ${expected.repo}@${expected.commit}`);
  }
  return { repo, commit };
}
