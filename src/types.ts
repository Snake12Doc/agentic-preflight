import type { ArchitectureReportResult } from "./architecture/result-types.js";

export type CheckStatus = "passed" | "failed" | "timed_out";

export interface CheckDefinition {
  command: string;
  args: string[];
  description?: string;
  timeoutMs?: number;
}

export interface PreflightConfig {
  version: 1;
  checks: Record<string, CheckDefinition>;
  security: {
    allowedExecutables: string[];
    maxTimeoutMs: number;
  };
}

export interface ArchitectureConnectionConfig {
  command: string;
  args: string[];
  language: string;
  timeoutMs: number;
  allowSemantic: boolean;
}

export interface PreflightConfigV2 extends Omit<PreflightConfig, "version"> {
  version: 2;
  architecture: ArchitectureConnectionConfig;
}

export type VersionedPreflightConfig = PreflightConfig | PreflightConfigV2;

export interface CheckResult {
  name: string;
  description?: string;
  status: CheckStatus;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
}

export interface PreflightReport {
  version: 1;
  root: string;
  startedAt: string;
  finishedAt: string;
  passed: boolean;
  results: CheckResult[];
}

export interface PreflightReportV2 extends Omit<PreflightReport, "version"> {
  version: 2;
  architecture: ArchitectureReportResult;
}

export type VersionedPreflightReport =
  | (PreflightReport & { architecture?: never })
  | PreflightReportV2;
