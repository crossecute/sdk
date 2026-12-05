import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { parsePlan } from "../src/plan.js";
import {
  requireSafeTx, multiSendCallOnly, parseSafeTxTypedData, safeTxFieldNames, safeTxHashes, serializeSafeTxFields,
} from "../src/safeTx.js";

// Written by test/SafeTx.t.sol's test_typedDataFile: a two-batch plan through MultiSendCallOnly.
const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const envelopeJson = read("out/test-safe-tx.json");
const plan = parsePlan(read("out/test-safe-tx-plan.json"));
const solidityHash = read("out/test-safe-tx-hash.txt").trim();

describe("Safe transaction typed data", () => {
  it("hashes as Solidity and the Safe do", () => {
    expect(safeTxHashes(parseSafeTxTypedData(envelopeJson)).safeTxHash).toBe(solidityHash);
  });

  it("carries exactly the plan's calls", () => {
    expect(() => requireSafeTx(plan, parseSafeTxTypedData(envelopeJson))).not.toThrow();
  });

  it("accepts the expected safeTxHash in any hex case", () => {
    expect(() => requireSafeTx(plan, parseSafeTxTypedData(envelopeJson), `0x${solidityHash.slice(2).toUpperCase()}`))
      .not.toThrow();
  });

  it("rejects a plan carried by a transaction with another safeTxHash", () => {
    const other = `0x${"11".repeat(32)}` as const;
    expect(() => requireSafeTx(plan, parseSafeTxTypedData(envelopeJson), other)).toThrow(`not the expected ${other}`);
  });

  it("rejects the expected hash when the nonce differs, though the calls match", () => {
    const envelope = parseSafeTxTypedData(envelopeJson);
    envelope.tx.nonce += 1n;
    expect(() => requireSafeTx(plan, envelope, solidityHash as `0x${string}`)).toThrow("not the expected");
  });

  it("refuses an expected hash that is not a 32-byte word", () => {
    expect(() => requireSafeTx(plan, parseSafeTxTypedData(envelopeJson), "0x1234")).toThrow("not a 32-byte hex word");
  });

  it("rejects MultiSend data that differs", () => {
    const envelope = parseSafeTxTypedData(envelopeJson);
    envelope.tx.data = `${envelope.tx.data}00`;
    expect(() => requireSafeTx(plan, envelope)).toThrow("MultiSend data");
  });

  it("rejects an unknown MultiSend", () => {
    const envelope = parseSafeTxTypedData(envelopeJson);
    envelope.tx.to = "0x0000000000000000000000000000000000000001";
    expect(() => requireSafeTx(plan, envelope)).toThrow("known MultiSendCallOnly");
  });

  it("rejects another Safe's domain", () => {
    const envelope = parseSafeTxTypedData(envelopeJson);
    envelope.safe = "0x0000000000000000000000000000000000000001";
    expect(() => requireSafeTx(plan, envelope)).toThrow("not the plan's owner");
  });

  it("rejects a gas refund", () => {
    const envelope = parseSafeTxTypedData(envelopeJson);
    envelope.tx.gasPrice = 1n;
    expect(() => requireSafeTx(plan, envelope)).toThrow("gas or refund");
  });

  it("rejects an extra domain field", () => {
    const raw = JSON.parse(envelopeJson);
    raw.domain.name = "Safe";
    expect(() => parseSafeTxTypedData(JSON.stringify(raw))).toThrow("exactly chainId and verifyingContract");
  });

  it("rejects reordered types", () => {
    const raw = JSON.parse(envelopeJson);
    raw.types.SafeTx.reverse();
    expect(() => parseSafeTxTypedData(JSON.stringify(raw))).toThrow("SafeTx types");
  });

  it("names each malformed message and domain field by its path", () => {
    const edited = (f: (raw: any) => void) => { const raw = JSON.parse(envelopeJson); f(raw); return JSON.stringify(raw); };
    expect(() => parseSafeTxTypedData(edited((r) => { r.message.to = 5; }))).toThrow("message.to: not an address");
    expect(() => parseSafeTxTypedData(edited((r) => { r.message.gasToken = "0x12"; }))).toThrow("message.gasToken: not an address");
    expect(() => parseSafeTxTypedData(edited((r) => { r.message.operation = "2"; }))).toThrow("message.operation: not 0 or 1");
    expect(() => parseSafeTxTypedData(edited((r) => { r.message.value = 1; }))).toThrow("message.value: not a decimal string");
    expect(() => parseSafeTxTypedData(edited((r) => { delete r.message.nonce; }))).toThrow("message: fields must be exactly");
    expect(() => parseSafeTxTypedData(edited((r) => { delete r.message; }))).toThrow("message: not an object");
    expect(() => parseSafeTxTypedData(edited((r) => { r.domain.verifyingContract = 1; }))).toThrow("domain.verifyingContract: not an address");
  });

  it("writes the message fields in SafeTx type order", () => {
    expect(Object.keys(serializeSafeTxFields(parseSafeTxTypedData(envelopeJson).tx))).toEqual(safeTxFieldNames);
  });

  it("writes addresses checksummed and data lowercase whatever their case in memory", () => {
    const refund: Address = "0x40A2aCCbd92BCA938b02010E17A5b8929b49130D";
    const tx = { ...parseSafeTxTypedData(envelopeJson).tx, gasToken: refund, refundReceiver: refund };
    const lower = (a: Address) => a.toLowerCase() as Address;
    const loose = {
      ...tx, to: lower(tx.to), gasToken: lower(refund), refundReceiver: lower(refund), data: `0x${tx.data.slice(2).toUpperCase()}` as Hex,
    };
    expect(loose.to).not.toBe(tx.to);
    expect(serializeSafeTxFields(loose)).toMatchObject({ to: tx.to, data: tx.data.toLowerCase(), gasToken: refund, refundReceiver: refund });
    expect(serializeSafeTxFields(loose)).toEqual(serializeSafeTxFields(tx));
  });

  it("repeats the Solidity MultiSendCallOnly table", () => {
    expect(multiSendCallOnly).toEqual(JSON.parse(read("vectors/multisend.json")));
  });
});
