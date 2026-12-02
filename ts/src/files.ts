import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { keccak256, stringToHex } from "viem";

/** The one accepted text of a file holding `body`. */
export function render(body: object): string {
  const text = JSON.stringify(body);
  return `{"keccak256":"${keccak256(stringToHex(text))}","body":${text}}\n`;
}

export const isCode = (error: unknown, code: string) => (error as NodeJS.ErrnoException).code === code;

export async function readBody(path: string): Promise<unknown> {
  const text = await readFile(path, "utf8");
  try {
    const { body } = JSON.parse(text) as { body: object };
    if (render(body) === text) return body;
  } catch {
    // Unparseable text is corrupt too.
  }
  throw new Error(`corrupt archive file: ${path}`);
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function makeDirectory(path: string): Promise<void> {
  const created = await mkdir(path, { recursive: true });
  if (!created) return;
  for (let at = path; at !== dirname(created); at = dirname(at)) await syncDirectory(dirname(at));
}

/**
 * Installs a complete, flushed file at once and never replaces one. Writing the same body again succeeds;
 * another body rejects.
 */
export async function writeOnce(path: string, body: object): Promise<void> {
  const text = render(body);
  const temporary = join(dirname(path), `.tmp-${randomUUID()}`);
  const handle = await open(temporary, "wx");
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    try {
      await link(temporary, path);
    } catch (error) {
      if (!isCode(error, "EEXIST")) throw error;
      if (await readFile(path, "utf8") !== text) throw new Error(`conflicting archive file: ${path}`);
    }
    await syncDirectory(dirname(path));
  } finally {
    await unlink(temporary);
  }
}
