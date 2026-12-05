import { TransmitterBaseAbi } from "@crossecute/protocol/abi";
import { type Address, type Hex, encodeFunctionData } from "viem";
import { type Call, encodeBootstrap, encodeCalls, encodeEvm, encodeEvmChain } from "./encoding.js";
import { type Codec, calls, constant, field, list, mapped, table } from "./codec.js";

export const PLAN_VERSION = "crossecute-plan/1";

/** A call the conduit's owner makes on the home chain. */
export type HomeCall = { to: Address; value: bigint; data: Hex };

/** One batch for the conduit's receiver on an EVM destination, as the Foundry script simulated it. */
export type Batch = {
  chainId: bigint;
  receiver: Address;
  bootstrap: boolean;
  gasUsed: bigint;
  attributes: Hex[];
  calls: Call[];
};

/** What `CrossecuteScript._writePlan` writes. */
export type Plan = {
  homeChainId: bigint;
  owner: Address;
  transmitter: Address;
  fee: bigint;
  calls: HomeCall[];
  batches: Batch[];
};

/**
 * `PlanJson.planFile`'s layout. Solidity writes plans, so only the reader is used; the writers record what
 * `PlanJson` emits: checksummed addresses and lowercase hex.
 */
const planCodec: Codec<Plan> = mapped(
  table({
    version: constant(PLAN_VERSION, "plan version"),
    homeChainId: field.uint,
    owner: field.checksummed,
    transmitter: field.checksummed,
    fee: field.uint,
    calls: list(table({ to: field.checksummed, value: field.uint, data: field.lowerBytes })),
    batches: list(table({
      chainId: field.uint, receiver: field.checksummed, bootstrap: field.boolean, gasUsed: field.uint,
      attributes: list(field.lowerBytes), calls,
    })),
  }),
  ({ version: _, ...plan }) => plan,
  (plan) => ({ ...plan, version: PLAN_VERSION as typeof PLAN_VERSION }),
);

/** Parses and type-checks a plan file. Does not check that its calls match its batches; see `requirePlan`. */
export function parsePlan(json: string): Plan {
  return planCodec.read(JSON.parse(json), "plan");
}

/** The transmitter calldata that carries `batch`, as `CrossecuteScript._homeCallFor` builds it. */
export function homeCalldata(batch: Batch): Hex {
  const body = encodeCalls(batch.calls);
  if (batch.bootstrap) {
    return encodeFunctionData({
      abi: TransmitterBaseAbi,
      functionName: "bootstrap",
      args: [encodeBootstrap(encodeEvmChain(batch.chainId), body), batch.attributes],
    });
  }
  return encodeFunctionData({
    abi: TransmitterBaseAbi,
    functionName: "sendMessage",
    args: [encodeEvm(batch.chainId, batch.receiver), body, batch.attributes],
  });
}

/**
 * Throws unless every home call is the transmitter call its batch implies, so a plan edited
 * after simulation cannot carry calldata other than what was simulated. Only the first call
 * may carry value: the transmitter top-up.
 */
export function requirePlan(plan: Plan): void {
  if (plan.calls.length === 0) throw new Error("plan has no calls");
  if (plan.calls.length !== plan.batches.length) throw new Error("plan has a different number of calls and batches");
  plan.calls.forEach((call, i) => {
    if (call.to !== plan.transmitter) throw new Error(`calls[${i}] is not to the transmitter`);
    if (i > 0 && call.value !== 0n) throw new Error(`calls[${i}] carries value`);
    if (call.data.toLowerCase() !== homeCalldata(plan.batches[i]).toLowerCase()) {
      throw new Error(`calls[${i}] does not carry batches[${i}]`);
    }
  });
}
