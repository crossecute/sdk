import { type Address, type PublicClient } from "viem";
import { type SyncClient, syncEvidenceArchive } from "./archiveSync.js";
import { address, object, text, uint } from "./json.js";
import { rpcEnvName } from "./scaffold.js";

/** What `crossecute archive` reads to find an archive and its source chain. */
export type ArchiveConfig = {
  directory: string;
  chainId: bigint;
  guard: Address;
  guardFromBlock: bigint;
  /** The environment variable holding the source RPC URL. */
  rpcEnv: string;
  segmentBlocks?: bigint;
  logRange?: bigint;
};

export function parseArchiveConfig(value: unknown): ArchiveConfig {
  const c = object(value, ["directory", "chainId", "guard", "guardFromBlock", "rpcEnv"], "config", ["segmentBlocks", "logRange"]);
  const optional = (key: "segmentBlocks" | "logRange") => c[key] === undefined ? undefined : uint(c[key], key);
  return {
    directory: text(c.directory, "directory"),
    chainId: uint(c.chainId, "chainId"),
    guard: address(c.guard, "guard"),
    guardFromBlock: uint(c.guardFromBlock, "guardFromBlock"),
    rpcEnv: rpcEnvName(text(c.rpcEnv, "rpcEnv"), "rpcEnv"),
    segmentBlocks: optional("segmentBlocks"),
    logRange: optional("logRange"),
  };
}

export type ArchiveClients = (rpcEnv: string) => SyncClient & PublicClient;

/** `crossecute archive sync <config>`. */
export async function syncFromConfig(
  value: unknown, rpcFor: ArchiveClients, { log = console.log }: { log?: (line: string) => void } = {},
) {
  const { rpcEnv, guardFromBlock, ...config } = parseArchiveConfig(value);
  const result = await syncEvidenceArchive({ ...config, fromBlock: guardFromBlock, rpc: rpcFor(rpcEnv), log });
  log(result.cursor === undefined
    ? `Nothing to archive: finalized block ${result.finalized} is before block ${guardFromBlock}.`
    : `Archived through block ${result.cursor}; finalized block ${result.finalized}.`);
  return result;
}
