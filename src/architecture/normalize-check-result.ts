import * as z from "zod/v4";
import { confidence, count, findingSchema, hasConsistentCounts, identifier, summarySchema } from "./analysis-schema.js";
import type { ArchitectureCheckRequest } from "./client-types.js";
import type { ArchitectureCheckResult } from "./result-types.js";

const completedSchema = z.object({
  status: z.enum(["PASS", "FAIL"]),
  error: z.never().exactOptional(),
  architecture: identifier,
  summary: summarySchema,
  findings: z.array(findingSchema),
  scope: z.object({
    mode: z.enum(["changed", "full"]),
    base: identifier,
    comparisonCommit: identifier,
    changedFiles: z.array(identifier),
  }).exactOptional(),
  semanticReview: z.object({
    reviewedFiles: count,
    confidenceThreshold: confidence,
    discardedFindings: count,
    model: identifier.exactOptional(),
  }).exactOptional(),
});

const errorSchema = z.object({
  status: z.literal("ERROR"),
  architecture: z.never().exactOptional(),
  summary: z.never().exactOptional(),
  findings: z.never().exactOptional(),
  scope: z.never().exactOptional(),
  semanticReview: z.never().exactOptional(),
  error: z.object({
    type: z.enum(["configuration", "analysis", "input", "runtime"]),
    code: identifier,
    message: z.string(),
    path: z.string().nullable(),
  }),
});

const responseSchema = z.object({
  isError: z.boolean().exactOptional(),
  structuredContent: z.discriminatedUnion("status", [completedSchema, errorSchema]),
});

const publicMessages = new Map([
  ["CONFIGURATION_FILE_NOT_FOUND", "ArchSentinel could not find architecture.yaml."],
  ["INVALID_YAML", "ArchSentinel could not read architecture.yaml as YAML."],
  ["INVALID_ARCHITECTURE_CONFIGURATION", "ArchSentinel rejected the architecture configuration."],
  ["UNSUPPORTED_CONFIGURATION_VERSION", "ArchSentinel does not support this architecture configuration version."],
  ["CONFIGURATION_RUNTIME_ERROR", "ArchSentinel could not load the architecture configuration."],
  ["SOURCE_ANALYSIS_ERROR", "ArchSentinel could not analyze the project."],
  ["LANGUAGE_REQUIRED", "ArchSentinel requires a language."],
  ["UNSUPPORTED_LANGUAGE", "ArchSentinel does not support the selected language."],
  ["RUNTIME_ERROR", "ArchSentinel encountered an unexpected error."],
]);

function matchesRequest(
  payload: z.output<typeof completedSchema>,
  request: ArchitectureCheckRequest,
): boolean {
  const usesGit = request.changed === true || request.base !== undefined;
  if (usesGit ? payload.scope?.base !== (request.base ?? "HEAD") : payload.scope !== undefined) {
    return false;
  }
  return (request.semantic === true) === (payload.semanticReview !== undefined);
}

function invalidResponse(language: string): ArchitectureCheckResult {
  return {
    status: "ERROR",
    language,
    error: { code: "INVALID_RESPONSE", message: "ArchSentinel returned an invalid MCP check result." },
  };
}

export function normalizeArchitectureCheckResult(
  response: unknown,
  request: ArchitectureCheckRequest,
): ArchitectureCheckResult {
  const { language } = request;
  const parsed = responseSchema.safeParse(response);
  if (!parsed.success) return invalidResponse(language);

  const { isError, structuredContent: payload } = parsed.data;
  if (payload.status === "ERROR") {
    if (isError !== true) return invalidResponse(language);
    const message = publicMessages.get(payload.error.code);
    return {
      status: "ERROR",
      language,
      error: message
        ? { code: "ARCHSENTINEL_ERROR", message, upstreamCode: payload.error.code }
        : { code: "ARCHSENTINEL_ERROR", message: "ArchSentinel could not complete the check." },
    };
  }
  // A valid architectural FAIL is not an MCP tool error.
  if (isError === true || !matchesRequest(payload, request) || !hasConsistentCounts(payload)) {
    return invalidResponse(language);
  }
  const { architecture: style, ...result } = payload;
  return { ...result, style, language };
}
