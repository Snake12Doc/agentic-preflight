import { expectTypeOf } from "vitest";
import type {
  ArchitectureCheckResult,
  ArchitectureReportResult,
} from "../src/architecture/result-types.js";
import type { PreflightReport } from "../src/index.js";
import type { PreflightReportV2, VersionedPreflightReport } from "../src/types.js";

const legacy = {
  version: 1,
  root: "/project",
  startedAt: "2026-11-20T12:00:00.000Z",
  finishedAt: "2026-11-20T12:00:01.000Z",
  passed: true,
  results: [
    {
      name: "architecture",
      status: "passed",
      exitCode: 0,
      durationMs: 125,
      stdout: "{}",
      stderr: "",
    },
  ],
} satisfies PreflightReport;

expectTypeOf(legacy).toExtend<VersionedPreflightReport>();
expectTypeOf<PreflightReport["version"]>().toEqualTypeOf<1>();
expectTypeOf<PreflightReportV2["results"]>().toEqualTypeOf<PreflightReport["results"]>();
expectTypeOf<VersionedPreflightReport["version"]>().toEqualTypeOf<1 | 2>();

const summary = {
  files: 2,
  assignedFiles: 2,
  unassignedFiles: 0,
  dependencies: 1,
  critical: 0,
  major: 0,
  minor: 0,
  info: 0,
};
const pass = {
  status: "PASS",
  language: "typescript",
  style: "hexagonal",
  summary,
  findings: [],
} satisfies ArchitectureReportResult;
const fail = {
  ...pass,
  status: "FAIL",
  summary: { ...summary, critical: 1 },
  findings: [
    {
      ruleId: "HEX-001",
      severity: "CRITICAL",
      title: "Forbidden layer dependency",
      message: "Domain depends on infrastructure.",
      file: "src/domain/order.ts",
      evidence: "src/domain/order.ts -> src/infrastructure/storage.ts",
      line: 2,
      dependencyTarget: "src/infrastructure/storage.ts",
    },
  ],
} satisfies ArchitectureReportResult;
const error = {
  status: "ERROR",
  language: "typescript",
  error: { code: "TIMEOUT", message: "ArchSentinel timed out." },
} satisfies ArchitectureReportResult;
const skipped = { status: "NOT_SELECTED" } satisfies ArchitectureReportResult;

const reports = [
  { ...legacy, version: 2, results: [], architecture: pass },
  { ...legacy, version: 2, passed: false, architecture: fail },
  { ...legacy, version: 2, passed: false, architecture: error },
  { ...legacy, version: 2, architecture: skipped },
] satisfies VersionedPreflightReport[];
expectTypeOf(reports).toExtend<PreflightReportV2[]>();

const { version: _version, ...reportFields } = legacy;
// @ts-expect-error Version 1 cannot carry a native result.
({ ...legacy, architecture: pass } satisfies VersionedPreflightReport);
// @ts-expect-error Version 2 always records architecture, even when omitted by selection.
({ ...reportFields, version: 2 } satisfies VersionedPreflightReport);
// @ts-expect-error A technical error cannot pretend to have analyzed the project.
({ ...error, findings: [] } satisfies ArchitectureReportResult);
// @ts-expect-error A completed analysis cannot also carry an error.
({ ...fail, error: error.error } satisfies ArchitectureReportResult);
// @ts-expect-error A completed analysis requires findings, even if the list is empty.
({ ...pass, findings: undefined } satisfies ArchitectureReportResult);
// @ts-expect-error An omitted check cannot claim a selected language.
({ ...skipped, language: "typescript" } satisfies ArchitectureReportResult);

const diagnostic = {
  ...pass,
  scope: { mode: "full", base: "HEAD", comparisonCommit: "abc", changedFiles: ["tsconfig.json"] },
  semanticReview: { reviewedFiles: 0, confidenceThreshold: 0.8, discardedFindings: 0 },
} satisfies ArchitectureCheckResult;
expectTypeOf(diagnostic).not.toExtend<ArchitectureReportResult>();
expectTypeOf(skipped).not.toExtend<ArchitectureCheckResult>();

function checkNarrowing(report: VersionedPreflightReport) {
  if (report.version === 1) {
    expectTypeOf(report).toExtend<PreflightReport>();
    return;
  }

  const architecture = report.architecture;
  if (architecture.status === "ERROR") {
    expectTypeOf(architecture.error.message).toEqualTypeOf<string>();
  } else if (architecture.status === "NOT_SELECTED") {
    expectTypeOf(architecture.language).toEqualTypeOf<undefined>();
  } else {
    expectTypeOf(architecture.findings[0]?.file).toEqualTypeOf<string | undefined>();
  }
}

expectTypeOf(checkNarrowing).toBeFunction();
