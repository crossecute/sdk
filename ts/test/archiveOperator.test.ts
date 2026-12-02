import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseArchiveConfig } from "../src/index.js";

const template = fileURLToPath(new URL("../../examples/archive-operator/", import.meta.url));
const run = promisify(execFile);

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "crossecute-operator-")); });
afterEach(() => rm(directory, { recursive: true, force: true }));

describe("archive operator runner", () => {
  /** A `crossecute` that records its arguments and exits 7 for the invocation named in FAIL_ON, such as `sync a.json`. */
  async function fake() {
    const calls = join(directory, "calls");
    const bin = join(directory, "crossecute");
    await writeFile(bin, `#!/usr/bin/env bash
echo "$*" >> "${calls}"
[[ "\${FAIL_ON:-}" == "$2 $(basename "$3")" ]] && { echo "boom" >&2; exit 7; }
exit 0
`);
    await chmod(bin, 0o755);
    const configs = join(directory, "configs");
    await mkdir(configs);
    for (const name of ["b.json", "a.json", "c.json.example", "notes.txt"]) await writeFile(join(configs, name), "{}");
    const invoked = async () => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean)
      .map((line) => line.replace(configs, "<configs>"));
    const pass = (env: Record<string, string> = {}, args = [configs]) =>
      run(join(template, "run.sh"), args, { env: { ...process.env, CROSSECUTE_BIN: bin, ...env } })
        .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
          (error: { code: number; stdout: string; stderr: string }) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));
    return { configs, invoked, pass };
  }

  it("syncs then verifies each *.json config in name order and ignores other files", async () => {
    const { invoked, pass } = await fake();
    expect(await pass()).toMatchObject({ code: 0, stderr: "" });
    expect(await invoked()).toEqual([
      "archive sync <configs>/a.json", "archive verify <configs>/a.json",
      "archive sync <configs>/b.json", "archive verify <configs>/b.json",
    ]);
  });

  it("stops at the first failing step and returns its status", async () => {
    const { invoked, pass } = await fake();
    const synced = await pass({ FAIL_ON: "sync a.json" });
    expect(synced.code).toBe(7);
    expect(synced.stderr).toContain("boom");
    expect(synced.stderr).toContain("failed: archive sync");
    expect(await invoked()).toEqual(["archive sync <configs>/a.json"]);
  });

  it("does not move on to the next config after a failed verify", async () => {
    const { invoked, pass } = await fake();
    expect((await pass({ FAIL_ON: "verify a.json" })).code).toBe(7);
    expect(await invoked()).toEqual(["archive sync <configs>/a.json", "archive verify <configs>/a.json"]);
  });

  it("fails without configs or with the wrong arguments, before running anything", async () => {
    const { invoked, pass } = await fake();
    const empty = join(directory, "empty");
    await mkdir(empty);
    expect(await pass({}, [empty])).toMatchObject({ code: 2 });
    expect((await pass({}, [])).code).toBe(2);
    expect((await pass({}, [empty, empty])).code).toBe(2);
    expect(await invoked()).toEqual([]);
  });
});

describe("archive operator template", () => {
  const read = (path: string) => readFile(join(template, path), "utf8");

  it("ships configs that name placeholders, and that parse once those are filled in", async () => {
    const examples = (await readdir(join(template, "configs"))).filter((name) => name.endsWith(".json.example"));
    expect(examples.length).toBeGreaterThan(0);
    const env = await read("archive.env.example");
    const compose = await read("compose.yaml");
    for (const name of examples) {
      const config = JSON.parse(await read(join("configs", name)));
      expect(() => parseArchiveConfig(config)).toThrow("guardFromBlock");
      const filled = parseArchiveConfig({ ...config, guardFromBlock: "1" });
      expect(filled.directory).toBe("/var/lib/crossecute-archive");
      expect(env).toContain(`${filled.rpcEnv}=\n`);
      expect(compose).toContain(`- ${filled.rpcEnv}\n`);
    }
  });

  it("pins one SDK version in the image and the compose file, and keeps no value for any RPC variable", async () => {
    const [, version] = /^ARG SDK_VERSION=(\d+\.\d+\.\d+)$/m.exec(await read("Dockerfile")) ?? [];
    expect(version).toBeDefined();
    const compose = await read("compose.yaml");
    expect(compose).toContain(`SDK_VERSION: "${version}"`);
    expect(compose).toContain(`crossecute-archive-operator:${version}`);
    expect(compose).not.toMatch(/https?:\/\//);
    expect(await read("archive.env.example")).not.toMatch(/=\S/);
  });
});
