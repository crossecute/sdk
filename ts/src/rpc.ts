import { BaseError, ContractFunctionRevertedError } from "viem";

/** Whether a read failed because the contract reverted, as opposed to the transport failing. */
export function isContractRevert(error: unknown): boolean {
  return error instanceof BaseError &&
    error.walk((cause) => cause instanceof ContractFunctionRevertedError) instanceof ContractFunctionRevertedError;
}
