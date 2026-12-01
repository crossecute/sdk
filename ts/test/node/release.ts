import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Abi, type Hex, keccak256 } from "viem";

/** The pinned protocol release, as docs/usage.md (Development) lays it out for the fork suite. */
export const protocolRoot = resolve(process.env.CROSSECUTE_PROTOCOL ?? new URL("../../../protocol", import.meta.url).pathname);
const guardOut = join(protocolRoot, "contracts/safe-guard/out");
const sdkOut = new URL("../../../out/", import.meta.url).pathname;

export const needed = ["Safe", "SafeProxyFactory", "CompatibilityFallbackHandler", "MultiSendCallOnly", "SignMessageLib",
  "AllowPolicy", "CrossecuteGuard"];

/** The protocol commit the SDK pins, which vectors/evidence.json records. */
const pinnedRevision: string = JSON.parse(readFileSync(new URL("../../../vectors/evidence.json", import.meta.url), "utf8")).revision;

/** Why the node tests cannot run here, or undefined when they can. */
export function releaseMissing(): string | undefined {
  const absent = needed.filter((name) => !existsSync(join(guardOut, `${name}.sol`, `${name}.json`)));
  if (absent.length) {
    return `no build of ${absent.join(", ")} under ${guardOut}: check out crossecute/protocol at the pinned revision ` +
      "into ./protocol (or set CROSSECUTE_PROTOCOL) and run `forge build --skip test --skip script` in contracts/safe-guard";
  }
  const revision = releaseRevision();
  if (revision !== undefined && revision !== pinnedRevision) {
    return `${protocolRoot} is at ${revision}, not the pinned ${pinnedRevision}`;
  }
  const stale = staleSources();
  if (stale) return `${stale} changed since the build under ${guardOut}: run \`forge build --skip test --skip script\` there`;
  const stubs = join(sdkOut, "NodeStubs.sol");
  return existsSync(stubs) ? undefined : `no build of test/NodeStubs.sol under ${sdkOut}: run forge build`;
}

/** A source file of the guard's build that no longer hashes as the build recorded, so the artifacts are not the checkout's. */
function staleSources(): string | undefined {
  const project = join(protocolRoot, "contracts/safe-guard");
  for (const name of ["CrossecuteGuard", "Safe"]) {
    const { metadata } = readJson(join(guardOut, `${name}.sol`, `${name}.json`));
    for (const [source, { keccak256: built }] of Object.entries(metadata?.sources ?? {})) {
      const path = resolve(project, source);
      if (existsSync(path) && keccak256(readFileSync(path)) !== built) return source;
    }
  }
  return undefined;
}

type Artifact = {
  abi: Abi;
  bytecode: { object: Hex; linkReferences?: Record<string, Record<string, { start: number; length: number }[]>> };
  metadata?: {
    settings?: { compilationTarget?: Record<string, string> };
    sources?: Record<string, { keccak256: Hex }>;
  };
};

const readJson = (path: string): Artifact => JSON.parse(readFileSync(path, "utf8"));

/** The artifact of `lib` compiled from `file`: forge writes a library under both relative and absolute source names. */
function libraryArtifact(out: string, file: string, lib: string): Artifact {
  const candidates = [join(out, `${lib}.sol`, `${lib}.json`),
    ...readdirSync(out, { withFileTypes: true }).filter((d) => d.isDirectory())
      .map((d) => join(out, d.name, `${lib}.sol`, `${lib}.json`))];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const artifact = readJson(path);
    if (artifact.metadata?.settings?.compilationTarget?.[file] === lib) return artifact;
  }
  throw new Error(`no artifact of ${file}:${lib} under ${out}`);
}

/** Creation code with every linked library's address filled in. `deployLibrary` deploys one from its linked code. */
async function linked(
  out: string, artifact: Artifact, deployLibrary: (code: Hex) => Promise<Hex>,
): Promise<Hex> {
  let code = artifact.bytecode.object.slice(2);
  for (const [file, libs] of Object.entries(artifact.bytecode.linkReferences ?? {})) {
    for (const [lib, places] of Object.entries(libs)) {
      const address = (await deployLibrary(await linked(out, libraryArtifact(out, file, lib), deployLibrary))).slice(2);
      for (const { start, length } of places) {
        code = code.slice(0, start * 2) + address.padStart(length * 2, "0") + code.slice((start + length) * 2);
      }
    }
  }
  return `0x${code}`;
}

export type Built = { abi: Abi; code: Hex };

/** A release contract's ABI and linked creation code. Libraries are deployed through `deployLibrary`. */
export async function releaseContract(name: string, deployLibrary: (code: Hex) => Promise<Hex>): Promise<Built> {
  const artifact = readJson(join(guardOut, `${name}.sol`, `${name}.json`));
  return { abi: artifact.abi, code: await linked(guardOut, artifact, deployLibrary) };
}

/** A contract of test/NodeStubs.sol, built by this project's own forge. */
export function stubContract(name: string): Built {
  const artifact = readJson(join(sdkOut, "NodeStubs.sol", `${name}.json`));
  return { abi: artifact.abi, code: artifact.bytecode.object };
}

/** The protocol checkout's commit, or undefined when it is not a git checkout. */
export function releaseRevision(): string | undefined {
  try {
    return execFileSync("git", ["-C", protocolRoot, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}
