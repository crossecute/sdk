import { dirname, join, resolve } from "node:path";
import { type Hex, getAddress } from "viem";
import {
  type AuthoritySubmissionRecord, checkedAuthoritySubmission, submitAuthorityCalldata,
} from "./authority.js";
import { makeDirectory, readBody, writeOnce } from "./files.js";
import { address, bytesHex, object, uint, word } from "./json.js";

const submissionDirectory = "submissions";

/**
 * `<directory>/<chainId>/<guard>/submissions/<updateHead>.json`. The directory may be an archive's: the
 * archive reads only its manifest and segments.
 */
function submissionPath(directory: string, { chainId, guard, updateHead }: Pick<AuthoritySubmissionRecord, "chainId" | "guard" | "updateHead">) {
  return join(resolve(directory), chainId.toString(), guard.toLowerCase(), submissionDirectory, `${updateHead}.json`);
}

/**
 * Saves a prepared authority submission before its transaction is sent. The file is installed whole and
 * flushed, and never replaced: saving the same bytes again succeeds, and different bytes for the same Safe
 * transaction (another signature set) reject. Returns the file's path.
 */
export async function saveAuthoritySubmission(directory: string, record: AuthoritySubmissionRecord): Promise<string> {
  checkedAuthoritySubmission(record);
  const path = submissionPath(directory, record);
  await makeDirectory(dirname(path));
  await writeOnce(path, {
    version: "1", chainId: record.chainId.toString(), guard: getAddress(record.guard), safe: getAddress(record.safe),
    updateHead: record.updateHead, submission: record.bytes,
  });
  return path;
}

/**
 * Reads a saved submission back, checking the file and the submission as `saveAuthoritySubmission` did.
 * `submitCalldata` is the transaction data for a receiver whose selected head is `previousUpdateHash`.
 */
export async function loadAuthoritySubmission(
  directory: string, key: Pick<AuthoritySubmissionRecord, "chainId" | "guard" | "updateHead">,
) {
  const path = submissionPath(directory, key);
  const o = object(await readBody(path), ["version", "chainId", "guard", "safe", "updateHead", "submission"], path);
  if (o.version !== "1") throw new Error(`${path}: unsupported submission version`);
  const record: AuthoritySubmissionRecord = {
    chainId: uint(o.chainId, `${path}.chainId`), guard: address(o.guard, `${path}.guard`), safe: address(o.safe, `${path}.safe`),
    updateHead: word(o.updateHead, `${path}.updateHead`), bytes: bytesHex(o.submission, `${path}.submission`) as Hex,
  };
  if (record.chainId !== key.chainId || record.guard !== getAddress(key.guard) || record.updateHead !== key.updateHead) {
    throw new Error(`${path}: belongs to another chain, guard or update`);
  }
  return { ...record, ...checkedAuthoritySubmission(record), submitCalldata: submitAuthorityCalldata(record) };
}
