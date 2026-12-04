#!/usr/bin/env node
// Writes a `vm.dumpState` file into an anvil node: each account's code, balance and nonce, and the
// storage slots the dump holds. Slots it does not hold keep the node's own (forked) values.
import { readFileSync } from "node:fs";

const [rpc, file] = process.argv.slice(2);
if (!rpc || !file) {
  console.error("usage: load-state.mjs <rpc-url> <dump.json>");
  process.exit(2);
}

const word = (hex) => `0x${BigInt(hex).toString(16).padStart(64, "0")}`;
const dump = JSON.parse(readFileSync(file, "utf8"));
const calls = [];
for (const [address, account] of Object.entries(dump)) {
  if (account.code && account.code !== "0x") calls.push(["anvil_setCode", [address, account.code]]);
  calls.push(["anvil_setBalance", [address, account.balance]]);
  calls.push(["anvil_setNonce", [address, account.nonce]]);
  for (const [slot, value] of Object.entries(account.storage ?? {})) {
    calls.push(["anvil_setStorageAt", [address, word(slot), word(value)]]);
  }
}

async function send(batch) {
  const response = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(batch.map(([method, params], id) => ({ jsonrpc: "2.0", id, method, params }))),
  });
  if (!response.ok) throw new Error(`${rpc} answered ${response.status}`);
  const failed = (await response.json()).filter((r) => r.error);
  for (const r of failed) console.error(`${batch[r.id][0]} ${batch[r.id][1][0] ?? ""}: ${r.error.message}`);
  if (failed.length) process.exit(1);
}

await send(calls);
// A client that forks the node reads state at a block number, and anvil answers for an existing block
// from that block's state, which predates these writes. A new block carries them.
await send([["evm_mine", []]]);
console.log(`${file}: ${Object.keys(dump).length} accounts, ${calls.length} writes`);
