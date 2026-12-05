import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Address, padHex, toHex } from "viem";
import { buildDeliveryBundle, serializeDeliveryBundle } from "../src/bundle.js";
import { sendMessageCalldataSigned, signedDispatchTx } from "../src/signed.js";
import { runCli } from "./cli.js";

// Written by test/SafeTx.t.sol's test_typedDataFile.
const out = (name: string) => fileURLToPath(new URL(`../../out/${name}`, import.meta.url));
const plan = out("test-safe-tx-plan.json"), safeTx = out("test-safe-tx.json");
const addr = (n: number) => padHex(toHex(n), { size: 20 }) as Address;
const OWNER = addr(0x1111);
const PIN = `example/ops@${"a".repeat(40)}`;

let directory: string, draft: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "crossecute-cli-"));
  draft = join(directory, "unsigned-bundle.json");
  const envelope = signedDispatchTx(1n, addr(0x7777), addr(0x2222), 1n, sendMessageCalldataSigned("0x000100000114", "0xc0de", []));
  await writeFile(draft, serializeDeliveryBundle(buildDeliveryBundle({ envelope, signatures: "0x" })));
});
afterAll(() => rm(directory, { recursive: true, force: true }));

const usageError = async (args: string[]) => {
  const run = await runCli(args);
  expect(run, args.join(" ")).toMatchObject({ status: 1, stdout: "" });
  expect(run.stderr, args.join(" ")).toMatch(/^usage: crossecute/);
};

describe("crossecute argument parsing", () => {
  it("refuses an unknown or missing command", async () => {
    await usageError([]);
    await usageError(["nope"]);
    await usageError(["toString"]);
  });

  it("checks a plan and its Safe transaction, with the expected hash before or after the paths", async () => {
    const hash = (await runCli(["check", plan, safeTx])).stdout.match(/safeTxHash: +(0x[0-9a-f]{64})/)![1];
    for (const args of [[plan, safeTx, "--safe-tx-hash", hash], ["--safe-tx-hash", hash, plan, safeTx]]) {
      expect(await runCli(["check", ...args])).toMatchObject({ status: 0, stderr: "" });
    }
    const wrong = await runCli(["check", plan, safeTx, "--safe-tx-hash", `0x${"00".repeat(32)}`]);
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).not.toMatch(/^usage/);
  });

  it("refuses malformed check arguments", async () => {
    await usageError(["check"]);
    await usageError(["check", plan, safeTx, "extra"]);
    await usageError(["check", plan, "--safe-tx-hash", `0x${"00".repeat(32)}`]);
    await usageError(["check", plan, safeTx, "--safe-tx-hash"]);
    await usageError(["check", plan, safeTx, "--safe-tx-hash", "0x01", "--safe-tx-hash", "0x01"]);
    await usageError(["check", plan, "--offline"]);
  });

  it("parses signing flags up to the terminal check", async () => {
    for (const flags of [["--attest", "attest.toml", "--producer", PIN], ["--producer", PIN, "--attest", "attest.toml"], ["--no-attest"]]) {
      const run = await runCli(["signed-propose", draft, OWNER, ...flags]);
      expect(run.stderr, flags.join(" ")).toBe("signing requires an interactive terminal");
    }
    expect((await runCli(["signed-confirm", draft, OWNER, "--attest", "a.toml", "--producer", "repo@main"])).stderr)
      .toBe("--producer must be <repo>@<full lowercase commit>");
  });

  it("refuses malformed signing flags", async () => {
    for (const command of ["signed-propose", "signed-confirm"]) {
      await usageError([command, draft, OWNER]);
      await usageError([command, draft, "--no-attest"]);
      await usageError([command, draft, OWNER, "extra", "--no-attest"]);
      await usageError([command, draft, OWNER, "--attest", "attest.toml"]);
      await usageError([command, draft, OWNER, "--no-attest", "--attest", "attest.toml"]);
      await usageError([command, draft, OWNER, "--no-attest", "--no-attest"]);
      await usageError([command, draft, OWNER, "--attest", "a.toml", "--producer", PIN, "--producer", PIN]);
      await usageError([command, draft, OWNER, "--attest", "a.toml", "--producer"]);
      await usageError([command, draft, OWNER, "--yes"]);
    }
    await usageError(["signed-export", draft]);
    await usageError(["signed-export", draft, OWNER, "--no-attest"]);
  });

  it("refuses malformed scaffold and archive arguments", async () => {
    await usageError(["scaffold", "signed-send", "config.json"]);
    await usageError(["scaffold", "signed-send", "config.json", "dir", "extra"]);
    await usageError(["archive", "sync"]);
    await usageError(["archive", "sync", "config.json", "--offline"]);
    await usageError(["archive", "verify", "config.json", "--max-lag", "1"]);
  });

  it("refuses malformed authority arguments before reading the config", async () => {
    const config = "missing-config.json";
    for (const args of [
      [], ["plan"], ["nope", config], ["toString", config], ["plan", config, "extra"], ["plan", config, "--propose"],
      ["plan", config, "--queue"], ["plan", config, "--save", "dir"], ["confirm", config], ["confirm", config, OWNER, "--propose", OWNER],
      ["prepare", config], ["prepare", config, "sigs.json", "--queue"], ["prepare", config, "--queue", "--queue"],
      ["prepare", config, "sigs.json", "--propose", OWNER], ["resend", config, "0x01"], ["resend", config, "0x01", "dir", "sigs.json", "extra"],
      ["resend", config, "0x01", "dir", "--save", "dir"],
    ]) await usageError(["authority", ...args]);
  });

  it("checks for a terminal before an authority proposal or confirmation reads anything", async () => {
    for (const args of [["plan", "missing-config.json", "--propose", OWNER], ["confirm", "missing-config.json", OWNER]]) {
      expect((await runCli(["authority", ...args])).stderr, args.join(" ")).toBe("signing requires an interactive terminal");
    }
  });
});
