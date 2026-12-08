import { ProtocolError, ProtocolErrorCode, SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { classifyArchitectureMcpFailure } from "../src/architecture/mcp-failure.js";
import { normalizeArchitectureCheckResult } from "../src/architecture/normalize-check-result.js";

const request = { language: "typescript" };
const cleanReport = {
  status: "PASS",
  architecture: "hexagonal",
  summary: {
    files: 2,
    assignedFiles: 2,
    unassignedFiles: 0,
    dependencies: 1,
    critical: 0,
    major: 0,
    minor: 0,
    info: 0,
  },
  findings: [],
};
const finding = {
  ruleId: "HEX-001",
  severity: "CRITICAL",
  title: "Forbidden layer dependency",
  message: "Domain depends on infrastructure.",
  file: "src/domain/order.ts",
  evidence: "src/domain/order.ts -> src/infrastructure/storage.ts",
  line: 2,
  relatedFile: "src/infrastructure/storage.ts",
  dependencyTarget: "src/infrastructure/storage.ts",
};
const scope = {
  mode: "full",
  base: "HEAD",
  comparisonCommit: "abc",
  changedFiles: ["tsconfig.json"],
};
const semanticReview = { reviewedFiles: 0, confidenceThreshold: 0.8, discardedFindings: 0 };
const managedError = {
  status: "ERROR",
  error: { type: "runtime", code: "RUNTIME_ERROR", message: "secret error", path: null },
};

describe("normalizeArchitectureCheckResult", () => {
  it("normalizes PASS from structured content, ignoring the text copy and unknown fields", () => {
    expect(normalizeArchitectureCheckResult({
      structuredContent: { ...cleanReport, raw: "discarded" },
      content: [{ type: "text", text: '{"status":"FAIL"}' }],
    }, request)).toEqual({
      status: "PASS",
      style: "hexagonal",
      language: "typescript",
      summary: cleanReport.summary,
      findings: [],
    });
  });

  it.each([{}, { isError: false }])("keeps FAIL as a gate result with MCP flags %j", (flags) => {
    const summary = { ...cleanReport.summary, critical: 1, info: 1 };
    const extraFinding = {
      ruleId: "CUSTOM-001",
      severity: "INFO",
      title: "Advisory finding",
      message: "A second result.",
      file: "src/domain/check.ts",
      evidence: "src/domain/check.ts",
      relatedFiles: ["src/domain/order.ts"],
    };
    expect(normalizeArchitectureCheckResult({
      ...flags,
      structuredContent: {
        ...cleanReport,
        status: "FAIL",
        summary,
        findings: [{ ...finding, raw: "discarded" }, extraFinding],
      },
    }, request)).toEqual({
      status: "FAIL",
      style: "hexagonal",
      language: "typescript",
      summary,
      findings: [finding, extraFinding],
    });
  });

  it("preserves valid Git and semantic metadata, including a review of zero files", () => {
    expect(normalizeArchitectureCheckResult({
      structuredContent: { ...cleanReport, scope, semanticReview },
    }, { ...request, changed: true, semantic: true })).toMatchObject({
      status: "PASS",
      scope,
      semanticReview,
    });
  });

  it("accepts Git scope from an explicit base without requiring changed: true", () => {
    const requestedScope = { ...scope, base: "develop", mode: "changed", changedFiles: [] };
    const result = normalizeArchitectureCheckResult({
      structuredContent: { ...cleanReport, scope: requestedScope },
    }, { ...request, base: "develop", changed: false, semantic: false });

    expect(result).toMatchObject({ status: "PASS", scope: requestedScope });
  });

  it("uses the explicit gate status rather than treating all findings as failures", () => {
    expect(normalizeArchitectureCheckResult({
      structuredContent: {
        ...cleanReport,
        summary: { ...cleanReport.summary, info: 1 },
        findings: [{ ...finding, severity: "INFO" }],
      },
    }, request)).toMatchObject({ status: "PASS", findings: [{ severity: "INFO" }] });
  });

  it.each([
    ["CONFIGURATION_FILE_NOT_FOUND", {
      code: "ARCHSENTINEL_ERROR",
      message: "ArchSentinel could not find architecture.yaml.",
      upstreamCode: "CONFIGURATION_FILE_NOT_FOUND",
    }],
    ["UNRECOGNIZED_PRIVATE_CODE", {
      code: "ARCHSENTINEL_ERROR",
      message: "ArchSentinel could not complete the check.",
    }],
  ])("normalizes a managed error with code %s without copying raw diagnostics", (code, error) => {
    expect(normalizeArchitectureCheckResult({
      isError: true,
      structuredContent: {
        status: "ERROR",
        error: { type: "configuration", code, message: "private detail", path: "/private/project" },
      },
    }, request)).toEqual({ status: "ERROR", language: "typescript", error });
  });

  it.each([
    { content: [{ type: "text", text: JSON.stringify(cleanReport) }] },
    { structuredContent: { status: "FAIL" } },
    { isError: true, structuredContent: cleanReport },
    {
      isError: false,
      structuredContent: {
        status: "ERROR",
        error: { type: "runtime", code: "RUNTIME_ERROR", message: "Unexpected runtime error.", path: null },
      },
    },
  ])("does not invent a result from an invalid MCP response (%#)", (response) => {
    expect(normalizeArchitectureCheckResult(response, request)).toMatchObject({
      status: "ERROR",
      language: "typescript",
      error: { code: "INVALID_RESPONSE" },
    });
  });

  it.each([
    ["a completed check with an error", { structuredContent: { ...cleanReport, error: managedError.error } }],
    ["an error with findings", { isError: true, structuredContent: { ...managedError, findings: [] } }],
    ["an error with scope", { isError: true, structuredContent: { ...managedError, scope } }],
    ["inconsistent file counts", {
      structuredContent: { ...cleanReport, summary: { ...cleanReport.summary, unassignedFiles: 1 } },
    }],
    ["a total that matches but is attributed to the wrong severity", {
      structuredContent: {
        ...cleanReport,
        status: "FAIL",
        summary: { ...cleanReport.summary, major: 1 },
        findings: [finding],
      },
    }],
  ])("rejects %s without returning contradictory fields", (_label, response) => {
    expect(normalizeArchitectureCheckResult(response, request)).toEqual({
      status: "ERROR",
      language: "typescript",
      error: { code: "INVALID_RESPONSE", message: "ArchSentinel returned an invalid MCP check result." },
    });
  });

  it.each([
    ["missing Git scope", cleanReport, { ...request, changed: true }],
    ["Git scope for a different base", { ...cleanReport, scope }, { ...request, base: "develop" }],
    ["unsolicited Git scope", { ...cleanReport, scope }, { ...request, changed: false }],
    ["missing semantic review", cleanReport, { ...request, semantic: true }],
    ["unsolicited semantic review", { ...cleanReport, semanticReview }, { ...request, semantic: false }],
  ])("rejects %s", (_label, structuredContent, checkRequest) => {
    expect(normalizeArchitectureCheckResult({ structuredContent }, checkRequest)).toMatchObject({
      status: "ERROR",
      error: { code: "INVALID_RESPONSE" },
    });
  });
});

describe("classifyArchitectureMcpFailure", () => {
  const privateDetail = "Authorization: Bearer secret-at-runtime";

  it.each([
    [
      "connection loss",
      new SdkError(SdkErrorCode.ConnectionClosed, privateDetail, { token: privateDetail }),
      "TRANSPORT_ERROR",
      "Could not complete the ArchSentinel MCP exchange.",
    ],
    [
      "request timeout",
      new SdkError(SdkErrorCode.RequestTimeout, privateDetail),
      "TIMEOUT",
      "The ArchSentinel MCP check timed out.",
    ],
    [
      "an invalid protocol result",
      new SdkError(SdkErrorCode.InvalidResult, privateDetail),
      "INVALID_RESPONSE",
      "ArchSentinel returned an invalid MCP check result.",
    ],
    [
      "a missing protocol method",
      new ProtocolError(ProtocolErrorCode.MethodNotFound, privateDetail),
      "INCOMPATIBLE_SERVER",
      "ArchSentinel MCP negotiation or capabilities are incompatible.",
    ],
    [
      "a raw error",
      new Error(privateDetail),
      "TRANSPORT_ERROR",
      "Could not complete the ArchSentinel MCP exchange.",
    ],
  ])("classifies %s without copying the SDK message or data", (_label, failure, code, message) => {
    expect(classifyArchitectureMcpFailure(failure, "check")).toEqual({ code, message });
  });

  it("treats an invalid discovery response as an incompatible contract", () => {
    const failure = new SdkError(SdkErrorCode.InvalidResult, privateDetail);
    expect(classifyArchitectureMcpFailure(failure, "discovery")).toMatchObject({
      code: "INCOMPATIBLE_SERVER",
    });
  });
});
