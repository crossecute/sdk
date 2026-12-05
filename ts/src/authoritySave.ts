import { dirname, join, resolve } from "node:path";
import { type AuthoritySubmissionRecord, checkedAuthoritySubmission } from "./authorityProposal.js";
import { submitAuthorityCalldata } from "./authorityRelay.js";
import { makeDirectory, readBody, writeOnce } from "./files.js";
import { address, bytesHex, object, uint, word } from "./json.js";

const submissionDirectory = "submissions";

type SubmissionKey = Pick<AuthoritySubmissionRecord, "chainId" | "guard" | "updateHead">;

/** The key in its one canonical form, rejecting anything that is not a chain ID, address and 32-byte word. */
const canonicalKey = ({ chainId, guard, updateHead }: SubmissionKey): SubmissionKey => ({
  chainId: uint(String(chainId), "chainId"), guard: address(guard, "guard"), updateHead: word(updateHead, "updateHead"),
});

/**
 * `<directory>/<chainId>/<guard>/submissions/<updateHead>.json`. The directory may be an archive's: the
 * archive reads only its manifest and segments.
 */
function submissionPath(directory: string, key: SubmissionKey) {
  const { chainId, guard, updateHead } = canonicalKey(key);
  return join(resolve(directory), chainId.toString(), guard.toLowerCase(), submissionDirectory, `${updateHead}.json`);
}

/**
 * Saves a prepared authority submission before its transaction is sent. The file is installed whole and
 * flushed, and never replaced: saving the same bytes again succeeds, and different bytes for the same Safe
 * transaction (another signature set) reject. Returns the file's path.
 */
export async function saveAuthoritySubmission(directory: string, given: AuthoritySubmissionRecord): Promise<string> {
  const record: AuthoritySubmissionRecord = {
    ...canonicalKey(given), safe: address(given.safe, "safe"), bytes: bytesHex(given.bytes, "bytes"),
  };
  checkedAuthoritySubmission(record);
  const path = submissionPath(directory, record);
  await makeDirectory(dirname(path));
  await writeOnce(path, {
    version: "1", chainId: record.chainId.toString(), guard: record.guard, safe: record.safe,
    updateHead: record.updateHead, submission: record.bytes,
  });
  return path;
}

/**
 * Reads a saved submission back, checking the file and the submission as `saveAuthoritySubmission` did.
 * `submitCalldata` is the transaction data for a receiver whose selected head is `previousUpdateHash`.
 */
export async function loadAuthoritySubmission(directory: string, given: SubmissionKey) {
  const key = canonicalKey(given);
  const path = submissionPath(directory, key);
  const o = object(await readBody(path), ["version", "chainId", "guard", "safe", "updateHead", "submission"], path);
  if (o.version !== "1") throw new Error(`${path}: unsupported submission version`);
  const record: AuthoritySubmissionRecord = {
    chainId: uint(o.chainId, `${path}.chainId`), guard: address(o.guard, `${path}.guard`), safe: address(o.safe, `${path}.safe`),
    updateHead: word(o.updateHead, `${path}.updateHead`), bytes: bytesHex(o.submission, `${path}.submission`),
  };
  if (record.chainId !== key.chainId || record.guard !== key.guard || record.updateHead !== key.updateHead) {
    throw new Error(`${path}: belongs to another chain, guard or update`);
  }
  return { ...record, ...checkedAuthoritySubmission(record), submitCalldata: submitAuthorityCalldata(record) };
}
