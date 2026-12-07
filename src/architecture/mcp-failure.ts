import { ProtocolError, ProtocolErrorCode, SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import type { ArchitectureClientError } from "./client-types.js";

const timeoutMessages = {
  discovery: "ArchSentinel discovery timed out.",
  languages: "Listing ArchSentinel languages timed out.",
  check: "The ArchSentinel MCP check timed out.",
  init: "ArchSentinel initialization timed out.",
};

export class ArchitectureMcpCancelled extends Error {
  constructor() {
    super("The ArchSentinel MCP operation was cancelled.");
  }
}

export function classifyArchitectureMcpFailure(
  failure: unknown,
  stage: keyof typeof timeoutMessages,
): ArchitectureClientError {
  if (failure instanceof ArchitectureMcpCancelled) {
    return { code: "CANCELLED", message: failure.message };
  }
  const sdkCode = failure instanceof SdkError ? failure.code : undefined;
  if (sdkCode === SdkErrorCode.RequestTimeout) {
    return {
      code: "TIMEOUT",
      message: timeoutMessages[stage],
    };
  }

  if (
    sdkCode === SdkErrorCode.CapabilityNotSupported ||
    sdkCode === SdkErrorCode.MethodNotSupportedByProtocolVersion ||
    (failure instanceof ProtocolError && failure.code === ProtocolErrorCode.MethodNotFound) ||
    (stage === "discovery" && (
      sdkCode === SdkErrorCode.InvalidResult ||
      sdkCode === SdkErrorCode.ListPaginationExceeded ||
      failure instanceof ProtocolError ||
      // SDK 2.0.0's legacy initialize exchange rejects an unsupported revision with a plain Error.
      (failure instanceof Error && failure.message.startsWith("Server's protocol version is not supported:"))
    ))
  ) {
    return { code: "INCOMPATIBLE_SERVER", message: "ArchSentinel MCP negotiation or capabilities are incompatible." };
  }

  if (sdkCode === SdkErrorCode.InvalidResult) {
    const operation = stage === "init" ? "init" : "check";
    return { code: "INVALID_RESPONSE", message: `ArchSentinel returned an invalid MCP ${operation} result.` };
  }

  return {
    code: "TRANSPORT_ERROR",
    message: stage === "discovery"
      ? "Could not connect to the ArchSentinel process."
      : "Could not complete the ArchSentinel MCP exchange.",
  };
}
