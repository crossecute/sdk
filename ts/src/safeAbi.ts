import { parseAbi } from "viem";

/** The Safe functions the SDK reads and encodes. Internal: `index.ts` does not export it. */
export const safeAbi = parseAbi([
  "function VERSION() view returns (string)",
  "function nonce() view returns (uint256)",
  "function getThreshold() view returns (uint256)",
  "function getStorageAt(uint256 offset, uint256 length) view returns (bytes)",
  "function checkSignatures(address executor, bytes32 dataHash, bytes signatures) view",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool success)",
]);

/** `MultiSend` and `MultiSendCallOnly`. */
export const multiSendAbi = parseAbi(["function multiSend(bytes transactions) payable"]);
