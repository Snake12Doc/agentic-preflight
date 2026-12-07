import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ArchitectureRequestOptions } from "./architecture/client-types.js";
import { openConfiguredArchitectureSession, runAndCloseArchitecture } from "./architecture/configured-session.js";
import type { ArchitectureReportResult } from "./architecture/result-types.js";
import { didPreflightPass, validateReport } from "./report-schema.js";
import type {
  CheckDefinition,
  CheckResult,
  PreflightConfig,
  PreflightConfigV2,
  PreflightReport,
  VersionedPreflightConfig,
  VersionedPreflightReport,
} from "./types.js";

const OUTPUT_LIMIT = 200_000;
const REPORT_DIRECTORY = ".agentic-preflight";
const REPORT_FILE = "latest-report.json";
export const ARCHITECTURE_CHECK = "architecture";

interface ProcessResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
}

function appendLimited(current: string, chunk: Buffer): string {
  if (current.length >= OUTPUT_LIMIT) {
    return current;
  }
  const next = current + chunk.toString("utf8");
  if (next.length <= OUTPUT_LIMIT) {
    return next;
  }
  return `${next.slice(0, OUTPUT_LIMIT)}\n[output truncated]`;
}

async function validateLocalExecutable(root: string, command: string): Promise<void> {
  // Absolute executables are trusted only when explicitly allowlisted by the config.
  if (isAbsolute(command) || !command.includes("/")) {
    return;
  }
  const executable = resolve(root, command);
  let realRoot: string;
  let realExecutable: string;
  try {
    [realRoot, realExecutable] = await Promise.all([realpath(root), realpath(executable)]);
  } catch {
    throw new Error(`Executable '${command}' does not exist or cannot be resolved`);
  }
  const pathFromRoot = relative(realRoot, realExecutable);
  if (pathFromRoot.startsWith("..") || isAbsolute(pathFromRoot)) {
    throw new Error(`Executable '${command}' resolves outside the project root`);
  }
}

export async function runProcess(
  root: string,
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<ProcessResult> {
  await validateLocalExecutable(root, command);

  return new Promise((resolvePromise, reject) => {
    const startedAt = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const detached = process.platform !== "win32";

    const child = spawn(command, args, {
      cwd: root,
      env: { ...process.env, CI: process.env.CI ?? "true" },
      shell: false,
      detached,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let forceKillTimer: NodeJS.Timeout | undefined;
    const kill = (signal: NodeJS.Signals) => {
      if (detached && child.pid) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Fall back to killing the immediate process below.
        }
      }
      child.kill(signal);
    };

    const killWindowsTree = () => {
      if (!child.pid) {
        return;
      }
      const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
      const taskkill = join(systemRoot, "System32", "taskkill.exe");
      const killer = spawn(taskkill, ["/pid", String(child.pid), "/t", "/f"], {
        shell: false,
        stdio: "ignore",
      });
      killer.on("error", () => child.kill("SIGKILL"));
      killer.unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === "win32") {
        killWindowsTree();
      } else {
        kill("SIGTERM");
        forceKillTimer = setTimeout(() => kill("SIGKILL"), 500);
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout = appendLimited(stdout, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = appendLimited(stderr, chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (!settled) {
        settled = true;
        reject(new Error(`Unable to run '${command}': ${error.message}`));
      }
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      // Keep timeout escalation scheduled: descendants in the process group can
      // outlive the immediate process and still need SIGKILL after SIGTERM.
      if (!settled) {
        settled = true;
        resolvePromise({
          exitCode,
          timedOut,
          durationMs: Date.now() - startedAt,
          stdout: stdout.trimEnd(),
          stderr: stderr.trimEnd(),
        });
      }
    });
  });
}

async function runCheck(
  root: string,
  name: string,
  definition: CheckDefinition,
  config: VersionedPreflightConfig,
): Promise<CheckResult> {
  if (!config.security.allowedExecutables.includes(definition.command)) {
    throw new Error(`Executable '${definition.command}' is not allowed`);
  }
  const timeoutMs = Math.min(
    definition.timeoutMs ?? config.security.maxTimeoutMs,
    config.security.maxTimeoutMs,
  );
  const result = await runProcess(root, definition.command, definition.args, timeoutMs);

  return {
    name,
    ...(definition.description ? { description: definition.description } : {}),
    status: result.timedOut ? "timed_out" : result.exitCode === 0 ? "passed" : "failed",
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

export async function runChecks(
  root: string,
  config: PreflightConfig,
  requestedNames?: string[],
): Promise<PreflightReport> {
  return runVersionedChecks(root, config, requestedNames);
}

function cancellationError(): DOMException {
  return new DOMException("The preflight run was cancelled.", "AbortError");
}

function assertActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw cancellationError();
}

async function runStaticArchitecture(
  root: string,
  config: PreflightConfigV2,
  options: ArchitectureRequestOptions,
): Promise<ArchitectureReportResult> {
  const { language } = config.architecture;
  // The gate is static even when the project allows diagnostics to use a model.
  const opened = await openConfiguredArchitectureSession(root, {
    ...config,
    architecture: { ...config.architecture, allowSemantic: false },
  }, options);
  const result = opened.ok
    ? await runAndCloseArchitecture(opened.value, () => opened.value.check({}, options))
    : opened;
  if (!result.ok) {
    if (result.error.code === "CANCELLED") throw cancellationError();
    return { status: "ERROR", language, error: result.error };
  }
  const { status, style, summary, findings } = result.value;
  return { status, language, style, summary, findings };
}

/** Shared orchestration for v1 and v2; report persistence belongs to the caller. */
export function runVersionedChecks(
  root: string,
  config: PreflightConfig,
  requestedNames?: readonly string[],
  options?: ArchitectureRequestOptions,
): Promise<PreflightReport>;
export function runVersionedChecks(
  root: string,
  config: VersionedPreflightConfig,
  requestedNames?: readonly string[],
  options?: ArchitectureRequestOptions,
): Promise<VersionedPreflightReport>;
export async function runVersionedChecks(
  root: string,
  config: VersionedPreflightConfig,
  requestedNames?: readonly string[],
  options: ArchitectureRequestOptions = {},
): Promise<VersionedPreflightReport> {
  const { signal } = options;
  assertActive(signal);
  const native = config.version === 2;
  const names = requestedNames?.length
    ? [...requestedNames]
    : [...Object.keys(config.checks), ...(native ? [ARCHITECTURE_CHECK] : [])];
  const unknown = names.filter((name) =>
    !(native && name === ARCHITECTURE_CHECK) && !Object.hasOwn(config.checks, name),
  );
  if (unknown.length) {
    throw new Error(`Unknown checks: ${unknown.join(", ")}`);
  }

  const startedAt = new Date().toISOString();
  const results: CheckResult[] = [];
  for (const name of names) {
    if (native && name === ARCHITECTURE_CHECK) continue;
    const definition = config.checks[name];
    if (definition) {
      results.push(await runCheck(root, name, definition, config));
      assertActive(signal);
    }
  }

  if (!native) {
    return {
      version: 1, root, startedAt, finishedAt: new Date().toISOString(),
      passed: didPreflightPass(results), results,
    };
  }

  const architecture: ArchitectureReportResult = names.includes(ARCHITECTURE_CHECK)
    ? await runStaticArchitecture(root, config, options)
    : { status: "NOT_SELECTED" };
  assertActive(signal);
  return {
    version: 2,
    root,
    startedAt,
    finishedAt: new Date().toISOString(),
    passed: didPreflightPass(results, architecture),
    results,
    architecture,
  };
}

export async function saveReport(
  root: string,
  report: VersionedPreflightReport,
  { signal }: ArchitectureRequestOptions = {},
): Promise<string> {
  assertActive(signal);
  const validated = validateReport(report);
  const directory = join(root, REPORT_DIRECTORY);
  await mkdir(directory, { recursive: true });
  const path = join(directory, REPORT_FILE);
  const temporaryPath = join(directory, `${REPORT_FILE}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, `${JSON.stringify(validated, null, 2)}\n`, { flag: "wx" });
    assertActive(signal);
    await rename(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
  return path;
}

export async function loadLatestVersionedReport(root: string): Promise<VersionedPreflightReport> {
  const path = join(root, REPORT_DIRECTORY, REPORT_FILE);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error("No preflight report exists yet. Run a check first.");
    }
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("Invalid preflight report: expected valid JSON.");
  }
  return validateReport(value);
}

/** Legacy reader for callers of the v1 library API. */
export async function loadLatestReport(root: string): Promise<PreflightReport> {
  const report = await loadLatestVersionedReport(root);
  if (report.version !== 1) {
    throw new Error("This reader supports only version 1 reports. Use 'agentic-preflight report' to read version 2.");
  }
  return report;
}
