import type { ArchitectureCheckResult } from "./result-types.js";

type CompletedCheck = Exclude<ArchitectureCheckResult, { status: "ERROR" }>;
type CheckError = Extract<ArchitectureCheckResult, { status: "ERROR" }>["error"];

export type ArchitectureClientError =
  | CheckError
  | { code: "CANCELLED"; message: string; upstreamCode?: never };

export type ArchitectureClientResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ArchitectureClientError };

export interface ArchitectureRequestOptions {
  signal?: AbortSignal;
}

export interface ArchitectureCheckRequest {
  language: string;
  changed?: boolean;
  base?: string;
  semantic?: boolean;
}

/**
 * Internal client for one trusted project. The adapter owns process configuration,
 * MCP discovery, and validation; callers can't choose a root or invoke raw tools.
 */
export interface ArchitectureClient {
  /** Open a session and check its advertised tool contract before reporting success. */
  connect(options?: ArchitectureRequestOptions): Promise<ArchitectureClientResult<void>>;
  listLanguages(
    options?: ArchitectureRequestOptions,
  ): Promise<ArchitectureClientResult<readonly string[]>>;
  /** PASS and FAIL are both successful calls; technical errors use the error branch. */
  check(
    request: ArchitectureCheckRequest,
    options?: ArchitectureRequestOptions,
  ): Promise<ArchitectureClientResult<CompletedCheck>>;
  /** Create the contract only on explicit request, without overwriting it. */
  init(
    options?: ArchitectureRequestOptions,
  ): Promise<ArchitectureClientResult<"created" | "already-exists">>;
  /** Release the session; closing an already-closed client succeeds. */
  close(): Promise<ArchitectureClientResult<void>>;
}
