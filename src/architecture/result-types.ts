type ArchitectureSeverity = "CRITICAL" | "MAJOR" | "MINOR" | "INFO";

interface ArchitectureFinding {
  ruleId: string;
  severity: ArchitectureSeverity;
  title: string;
  message: string;
  file: string;
  evidence: string;
  line?: number;
  relatedFile?: string;
  relatedFiles?: string[];
  layer?: string;
  dependencyTarget?: string;
  confidence?: number;
}

interface ArchitectureSummary {
  files: number;
  assignedFiles: number;
  unassignedFiles: number;
  dependencies: number;
  critical: number;
  major: number;
  minor: number;
  info: number;
}

export const architectureErrorCodes = [
  "ARCHSENTINEL_ERROR",
  "INVALID_RESPONSE",
  "INCOMPATIBLE_SERVER",
  "UNSUPPORTED_OPTION",
  "TRANSPORT_ERROR",
  "TIMEOUT",
] as const;

type ArchitectureErrorCode = (typeof architectureErrorCodes)[number];

interface ArchitectureCompletedResult {
  status: "PASS" | "FAIL";
  language: string;
  style: string;
  summary: ArchitectureSummary;
  findings: ArchitectureFinding[];
  error?: never;
}

interface ArchitectureErrorResult {
  status: "ERROR";
  language: string;
  error: {
    code: ArchitectureErrorCode;
    message: string;
    upstreamCode?: string;
  };
  style?: never;
  summary?: never;
  findings?: never;
  scope?: never;
  semanticReview?: never;
}

interface ArchitectureNotSelected {
  status: "NOT_SELECTED";
  language?: never;
  style?: never;
  summary?: never;
  findings?: never;
  error?: never;
}

export type ArchitectureReportResult = (
  | ArchitectureCompletedResult
  | ArchitectureErrorResult
  | ArchitectureNotSelected
) & {
  scope?: never;
  semanticReview?: never;
};

export type ArchitectureCheckResult =
  | (ArchitectureCompletedResult & {
      scope?: {
        mode: "full" | "changed";
        base: string;
        comparisonCommit: string;
        changedFiles: string[];
      };
      semanticReview?: {
        reviewedFiles: number;
        confidenceThreshold: number;
        discardedFindings: number;
        model?: string;
      };
    })
  | ArchitectureErrorResult;
