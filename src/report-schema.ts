import * as z from "zod/v4";
import { findingSchema, hasConsistentCounts, identifier, summarySchema } from "./architecture/analysis-schema.js";
import { architectureErrorCodes, type ArchitectureReportResult } from "./architecture/result-types.js";
import type { CheckResult, VersionedPreflightReport } from "./types.js";

const commandResultSchema = z.strictObject({
  name: identifier,
  description: z.string().exactOptional(),
  status: z.enum(["passed", "failed", "timed_out"]),
  exitCode: z.int().nullable(),
  durationMs: z.int().nonnegative(),
  stdout: z.string(),
  stderr: z.string(),
}).refine(
  ({ status, exitCode }) => status === "timed_out" || (status === "passed") === (exitCode === 0),
  { path: ["exitCode"] },
);

const architectureSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("NOT_SELECTED") }),
  z.strictObject({
    status: z.enum(["PASS", "FAIL"]),
    language: identifier,
    style: identifier,
    summary: summarySchema.strict(),
    findings: z.array(findingSchema.strict()),
  }).refine(hasConsistentCounts, { path: ["summary"] }),
  z.strictObject({
    status: z.literal("ERROR"),
    language: identifier,
    error: z.strictObject({
      code: z.enum(architectureErrorCodes),
      message: identifier,
      upstreamCode: identifier.exactOptional(),
    }),
  }),
]);

export function didPreflightPass(
  results: readonly CheckResult[],
  architecture?: ArchitectureReportResult,
): boolean {
  return results.every(({ status }) => status === "passed") &&
    (architecture === undefined || architecture.status === "PASS" || architecture.status === "NOT_SELECTED");
}

const reportFields = {
  root: identifier,
  startedAt: z.iso.datetime({ offset: true }),
  finishedAt: z.iso.datetime({ offset: true }),
  passed: z.boolean(),
  results: z.array(commandResultSchema),
};

const reportSchema = z.discriminatedUnion("version", [
  z.strictObject({ version: z.literal(1), ...reportFields }),
  z.strictObject({ version: z.literal(2), ...reportFields, architecture: architectureSchema }),
]).refine(
  (report) => report.passed === didPreflightPass(report.results, report.version === 2 ? report.architecture : undefined),
  { path: ["passed"] },
);

export function validateReport(value: unknown): VersionedPreflightReport {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid preflight report: expected a report object.");
  }
  if (!("version" in value) || (value.version !== 1 && value.version !== 2)) {
    throw new Error("Unsupported preflight report version (expected 1 or 2).");
  }
  const parsed = reportSchema.safeParse(value);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".") || "report";
    throw new Error(`Invalid preflight report: ${field} does not match the version ${value.version} schema.`);
  }
  return parsed.data;
}
