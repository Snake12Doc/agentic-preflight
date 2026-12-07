import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONFIG_FILE, parseVersionedConfig } from "../src/config.js";
import { loadLatestReport, loadLatestVersionedReport, runVersionedChecks, saveReport } from "../src/runner.js";
import type { CheckDefinition, PreflightReport, PreflightReportV2 } from "../src/types.js";
import { cleanupTimeoutProcesses, expectTimeoutProcessesStopped } from "./helpers/timeout-process.js";

const fixture = fileURLToPath(new URL("./fixtures/archsentinel-mcp-stdio.mjs", import.meta.url));
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const archsentinelMcp = process.env.ARCHSENTINEL_MCP ?? "";
const roots: string[] = [];
const modelKey = "ARCHSENTINEL_LLM_API_KEY";

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function newProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "agentic-preflight-architecture-"));
  roots.push(root);
  return realpath(root);
}

const finding = {
  ruleId: "HEX-001", severity: "CRITICAL", title: "Forbidden dependency",
  file: "src/domain/order.ts", line: 7, message: "Domain depends on infrastructure.", evidence: "dependency",
};

function architectureResponse(status: "PASS" | "FAIL") {
  return {
    content: [],
    structuredContent: {
      status,
      architecture: "hexagonal",
      summary: {
        files: 2, assignedFiles: 2, unassignedFiles: 0, dependencies: 1,
        critical: status === "FAIL" ? 1 : 0, major: 0, minor: 0, info: 0,
      },
      findings: status === "FAIL" ? [finding] : [],
    },
  };
}

const rejectedContract = {
  content: [{ type: "text", text: "private upstream output" }],
  isError: true,
  structuredContent: {
    status: "ERROR",
    error: {
      type: "configuration", code: "CONFIGURATION_FILE_NOT_FOUND",
      message: "private upstream message", path: "/private/architecture.yaml",
    },
  },
};

const property = { type: "string", minLength: 1 };
const tools = Object.entries({
  archsentinel_list_languages: {},
  archsentinel_check: {
    project_root: property, language: property, base: property,
    changed: { type: "boolean" }, semantic: { type: "boolean" },
  },
  archsentinel_init: { project_root: property },
}).map(([name, properties]) => ({
  name, inputSchema: { type: "object", properties, additionalProperties: false },
}));

const logCommand = `
  const name = process.argv[1];
  require('node:fs').appendFileSync('requests.log', JSON.stringify({ method: 'command', name }) + '\\n');
  process.stdout.write(name);
  process.exitCode = Number(process.argv[2]);
`;

function command(name: string, exitCode = 0, script = logCommand): CheckDefinition {
  return { command: process.execPath, args: ["-e", script, name, String(exitCode)] };
}

function configFor({
  checks = { test: command("test") },
  scenario = {},
  executable = process.execPath,
  allowSemantic = false,
  timeoutMs = 2_500,
}: {
  checks?: Record<string, CheckDefinition>;
  scenario?: object;
  executable?: string;
  allowSemantic?: boolean;
  timeoutMs?: number;
} = {}) {
  return parseVersionedConfig({
    version: 2,
    checks,
    architecture: {
      command: executable,
      args: [fixture, JSON.stringify({ tools, checkResult: architectureResponse("PASS"), ...scenario })],
      language: "typescript",
      allowSemantic,
      timeoutMs,
    },
    security: { allowedExecutables: [process.execPath, executable], maxTimeoutMs: 5_000 },
  });
}

async function readLog(root: string) {
  const lines = await readFile(join(root, "requests.log"), "utf8");
  return lines.trimEnd().split("\n").map((line) => JSON.parse(line) as {
    method: string;
    name?: string;
    params?: unknown;
  });
}

async function expectArchitectureStopped(root: string) {
  const pid = Number(await readFile(join(root, "server.pid"), "utf8"));
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
}

const architectureCalls = (root: string) => [
  { name: "archsentinel_list_languages", arguments: {} },
  { name: "archsentinel_check", arguments: { project_root: root, language: "typescript" } },
];

describe("internal architecture gate", () => {
  it.each([
    { exitCode: 0, commandStatus: "passed", archStatus: "PASS", passed: true },
    { exitCode: 0, commandStatus: "passed", archStatus: "FAIL", passed: false },
    { exitCode: 1, commandStatus: "failed", archStatus: "PASS", passed: false },
    { exitCode: 1, commandStatus: "failed", archStatus: "FAIL", passed: false },
  ] as const)("combines a $commandStatus test with architecture $archStatus", async ({
    exitCode, commandStatus, archStatus, passed,
  }) => {
    const root = await newProject();
    const checkResult = architectureResponse(archStatus);
    const config = configFor({ checks: { test: command("test", exitCode) }, scenario: { checkResult } });
    const report = await runVersionedChecks(root, config);

    expect(report).toMatchObject({
      version: 2, root, passed,
      results: [{ name: "test", status: commandStatus, exitCode, stdout: "test" }],
    });
    expect(report.architecture).toEqual({
      status: archStatus, language: "typescript", style: "hexagonal",
      summary: checkResult.structuredContent.summary, findings: checkResult.structuredContent.findings,
    });
    const log = await readLog(root);
    expect(log[0]).toEqual({ method: "command", name: "test" });
    expect(log[1]?.method).toBe("initialize");
    expect(log.filter(({ method }) => method === "tools/call").map(({ params }) => params))
      .toEqual(architectureCalls(root));
    await expectArchitectureStopped(root);
    await expect(stat(join(root, ".agentic-preflight"))).rejects.toHaveProperty("code", "ENOENT");
  });

  it.each([
    { label: "an omitted selection", selection: undefined },
    { label: "an empty selection", selection: [] },
    { label: "an explicit combined selection", selection: ["test", "lint", "architecture"] },
  ])("runs all requested checks for $label", async ({ selection }) => {
    const root = await newProject();
    const report = await runVersionedChecks(root, configFor({
      checks: { test: command("test"), lint: command("lint") },
    }), selection);

    expect(report.passed).toBe(true);
    expect(report.results.map(({ name }) => name)).toEqual(["test", "lint"]);
    const log = await readLog(root);
    expect(log.slice(0, 3).map(({ method, name }) => name ?? method)).toEqual(["test", "lint", "initialize"]);
    expect(log.filter(({ method }) => method === "tools/call").map(({ params }) => params))
      .toEqual(architectureCalls(root));
  });

  it("preserves explicit command order and repetition but runs native architecture only once, last", async () => {
    const root = await newProject();
    const config = configFor({ checks: { test: command("test"), lint: command("lint") } });
    const report = await runVersionedChecks(root, config, ["architecture", "lint", "test", "architecture", "lint"]);

    expect(report.results.map(({ name }) => name)).toEqual(["lint", "test", "lint"]);
    const log = await readLog(root);
    expect(log.slice(0, 4).map(({ method, name }) => name ?? method)).toEqual(["lint", "test", "lint", "initialize"]);
    expect(log.filter(({ method }) => method === "tools/call").map(({ params }) => params))
      .toEqual(architectureCalls(root));
  });

  it("does not launch ArchSentinel for a command-only selection in v2", async () => {
    const root = await newProject();
    const config = configFor({ checks: { test: command("test"), lint: command("lint") } });
    const report = await runVersionedChecks(root, config, ["lint"]);

    expect(report).toMatchObject({
      version: 2, passed: true, architecture: { status: "NOT_SELECTED" }, results: [{ name: "lint" }],
    });
    expect(await readLog(root)).toEqual([{ method: "command", name: "lint" }]);
    await expect(stat(join(root, "server.pid"))).rejects.toHaveProperty("code", "ENOENT");
  });

  it.each([
    { label: "selected explicitly", selection: ["architecture"], checks: { test: command("test") }, status: "FAIL" },
    { label: "the only configured check", selection: undefined, checks: {}, status: "PASS" },
  ] as const)("runs only architecture when it is $label", async ({ selection, checks, status }) => {
    const root = await newProject();
    const config = configFor({ checks, scenario: { checkResult: architectureResponse(status) } });
    const report = await runVersionedChecks(root, config, selection);

    expect(report).toMatchObject({
      version: 2, passed: status === "PASS", architecture: { status }, results: [],
    });
    const log = await readLog(root);
    expect(log[0]?.method).toBe("initialize");
    expect(log.filter(({ method }) => method === "tools/call").map(({ params }) => params))
      .toEqual(architectureCalls(root));
  });

  it("validates the entire selection before launching any process", async () => {
    const root = await newProject();
    const config = configFor();
    await expect(runVersionedChecks(root, config, ["test", "architecture", "missing", "constructor"]))
      .rejects.toThrow("Unknown checks: missing, constructor");
    await expect(stat(join(root, "requests.log"))).rejects.toHaveProperty("code", "ENOENT");
    await expect(stat(join(root, "server.pid"))).rejects.toHaveProperty("code", "ENOENT");
  });

  it("keeps the gate static and does not pass model credentials even when diagnostics allow it", async () => {
    const root = await newProject();
    vi.stubEnv(modelKey, "agentic-preflight-test-value");
    const config = configFor({
      allowSemantic: true,
      scenario: { environmentProbe: { [modelKey]: "agentic-preflight-test-value" } },
    });
    const report = await runVersionedChecks(root, config, ["architecture"]);
    expect(report.passed).toBe(true);
    expect(config).toMatchObject({ architecture: { allowSemantic: true } });
    const log = await readLog(root);
    expect(log.filter(({ method }) => method === "tools/call").map(({ params }) => params))
      .toEqual(architectureCalls(root));
    const environment = JSON.parse(await readFile(join(root, "environment-probe.json"), "utf8"));
    expect(environment[modelKey]).toEqual({ present: false, matches: false });
  });

  it("preserves command results and a sanitized diagnostic on an architecture error", async () => {
    const root = await newProject();
    const config = configFor({ scenario: { checkResult: rejectedContract } });
    const report = await runVersionedChecks(root, config);

    expect(report.passed).toBe(false);
    expect(report.results).toMatchObject([{ name: "test", status: "passed" }]);
    expect(report.architecture).toEqual({
      status: "ERROR", language: "typescript",
      error: {
        code: "ARCHSENTINEL_ERROR", upstreamCode: "CONFIGURATION_FILE_NOT_FOUND",
        message: "ArchSentinel could not find architecture.yaml.",
      },
    });
    await expectArchitectureStopped(root);
  });

  it("returns a failing gate if the ArchSentinel executable cannot be launched", async () => {
    const root = await newProject();
    const config = configFor({ executable: join(root, "missing.exe") });
    const report = await runVersionedChecks(root, config);

    expect(report).toMatchObject({
      passed: false, results: [{ name: "test", status: "passed" }],
      architecture: { status: "ERROR", language: "typescript", error: { code: "TRANSPORT_ERROR" } },
    });
    expect(JSON.stringify(report)).not.toContain("missing.exe");
  });

  it("treats an architecture timeout as a gate error rather than cancellation", async () => {
    const root = await newProject();
    const config = configFor({ scenario: { stallOn: "archsentinel_check" } });
    const report = await runVersionedChecks(root, config);

    expect(report).toMatchObject({
      passed: false, results: [{ name: "test", status: "passed" }],
      architecture: { status: "ERROR", language: "typescript", error: { code: "TIMEOUT" } },
    });
    await expectArchitectureStopped(root);
  }, 10_000);

  it("continues through a command timeout and runs architecture last", async () => {
    const root = await newProject();
    const test = command("test", 0, `${logCommand}\nsetInterval(() => {}, 1000);`);
    const report = await runVersionedChecks(root, configFor({
      checks: { test: { ...test, timeoutMs: 1_500 }, lint: command("lint") },
    }));

    expect(report).toMatchObject({
      passed: false,
      results: [{ name: "test", status: "timed_out" }, { name: "lint", status: "passed" }],
      architecture: { status: "PASS" },
    });
    const log = await readLog(root);
    expect(log.slice(0, 3).map(({ method, name }) => name ?? method)).toEqual(["test", "lint", "initialize"]);
  }, 10_000);

  it("closes a cancelled architecture request and rejects without returning a gate result", async () => {
    const root = await newProject();
    const controller = new AbortController();
    const config = configFor({ timeoutMs: 5_000, scenario: { stallOn: "archsentinel_check" } });
    const execution = runVersionedChecks(root, config, undefined, { signal: controller.signal });
    const rejection = expect(execution).rejects.toMatchObject({ name: "AbortError", message: "The preflight run was cancelled." });

    try {
      await expect.poll(async () => (await readLog(root)).some(({ method, params }) =>
        method === "tools/call" && JSON.stringify(params).includes('"archsentinel_check"'),
      ), { timeout: 2_500 }).toBe(true);
    } finally {
      controller.abort("private cancellation reason");
      await rejection;
    }
    await expectArchitectureStopped(root);
  }, 10_000);

  it("still runs a v1 command named architecture without starting ArchSentinel", async () => {
    const root = await newProject();
    const config = parseVersionedConfig({
      version: 1, checks: { architecture: command("architecture", 1) },
      security: { allowedExecutables: [process.execPath], maxTimeoutMs: 2_500 },
    });
    const report = await runVersionedChecks(root, config, ["architecture"]);

    expect(report).toMatchObject({
      version: 1, passed: false, results: [{ name: "architecture", status: "failed", exitCode: 1 }],
    });
    expect(report).not.toHaveProperty("architecture");
    expect(await readLog(root)).toEqual([{ method: "command", name: "architecture" }]);
  });
});

function runCli(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    env: { ...process.env, AGENTIC_PREFLIGHT_ROOT: root },
    encoding: "utf8",
    timeout: 10_000,
  });
  expect(result.error).toBeUndefined();
  return result;
}

const reportPath = (root: string) => join(root, ".agentic-preflight", "latest-report.json");
const legacyConfig = (checks: Record<string, CheckDefinition>) => ({
  version: 1 as const, checks,
  security: { allowedExecutables: [process.execPath], maxTimeoutMs: 5_000 },
});

describe.skipIf(!archsentinelMcp)("real ArchSentinel MCP integration", () => {
  const example = fileURLToPath(new URL("../examples/archsentinel-demo/", import.meta.url));
  const processProbe = fileURLToPath(new URL("./fixtures/observe-archsentinel.cjs", import.meta.url));
  const preflightCall = { name: "run_preflight", arguments: {} };

  async function prepareProject(launchArgs = [archsentinelMcp]): Promise<string> {
    if (!isAbsolute(archsentinelMcp) || !(await stat(archsentinelMcp)).isFile()) {
      throw new Error("ARCHSENTINEL_MCP must be an absolute path to the built ArchSentinel dist/mcp.js.");
    }

    const root = await newProject();
    await cp(example, root, {
      recursive: true,
      filter: (source) => basename(source) !== ".agentic-preflight",
    });
    const configPath = join(root, CONFIG_FILE);
    const legacy = parseVersionedConfig(JSON.parse(await readFile(configPath, "utf8")));
    const checks = Object.fromEntries(["test", "typecheck"].map((name) => {
      const check = legacy.checks[name];
      const [script, ...args] = check?.args ?? [];
      if (!check || !script) throw new Error(`The example must define the '${name}' check.`);
      return [name, { ...check, command: process.execPath, args: [resolve(example, script), ...args] }];
    }));
    await writeFile(configPath, JSON.stringify({
      version: 2,
      checks,
      architecture: { command: process.execPath, args: launchArgs, language: "typescript" },
      security: { allowedExecutables: [process.execPath], maxTimeoutMs: 30_000 },
    }));
    return root;
  }

  function preflightTransport(root: string) {
    return new StdioClientTransport({
      command: process.execPath, args: [cli, "mcp"], cwd: root,
      env: { AGENTIC_PREFLIGHT_ROOT: root },
    });
  }

  function newClient() {
    return new Client({ name: "architecture-integration-test", version: "1.0.0" });
  }

  async function observedPids(root: string): Promise<number[]> {
    const raw = await readFile(join(root, "archsentinel-processes.log"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const pids = raw.trim().split("\n").filter(Boolean).map(Number);
    if (pids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)) throw new Error("Invalid ArchSentinel PID");
    return pids;
  }

  async function waitForHeldResponse(root: string): Promise<number> {
    const heldFile = join(root, "archsentinel-response-held");
    await expect.poll(async () => (await stat(heldFile).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }))?.size ?? 0, { timeout: 12_000 }).toBeGreaterThan(0);
    const [pid] = await observedPids(root);
    expect(await readFile(heldFile, "utf8")).toBe(String(pid));
    if (pid === undefined) throw new Error("Missing ArchSentinel PID");
    return pid;
  }

  async function closeObservedClient(client: Client, root: string, preflightPid: number | null): Promise<void> {
    try {
      await client.close();
    } finally {
      if (preflightPid !== null) {
        for (const pid of await observedPids(root)) {
          await cleanupTimeoutProcesses({ parentPid: preflightPid, childPid: pid });
        }
      }
    }
  }

  it.each(["PASS", "FAIL", "ERROR"] as const)("persists %s from the real servers", async (status) => {
    const root = await prepareProject();

    const contractPath = join(root, "architecture.yaml");
    if (status === "FAIL") {
      const contract = await readFile(contractPath, "utf8");
      await writeFile(contractPath, contract.replace(
        /^rules:/m,
        "    infrastructure:\n      paths: [src/infrastructure/**]\n      can_depend_on: []\nrules:",
      ));
      await mkdir(join(root, "src", "infrastructure"));
      await writeFile(join(root, "src", "infrastructure", "storage.ts"), 'export const storageDriver = "memory";\n');
      const domain = join(root, "src", "domain", "order.ts");
      await writeFile(domain, `import "../infrastructure/storage.js";\n${await readFile(domain, "utf8")}`);
    } else if (status === "ERROR") {
      await rm(contractPath);
    }

    const client = newClient();
    try {
      await client.connect(preflightTransport(root));
      const result = await client.callTool(preflightCall);
      expect(result.isError).toBe(status !== "PASS");
      const report = result.structuredContent?.report;
      expect(report).toMatchObject({
        version: 2,
        root,
        passed: status === "PASS",
        results: [
          { name: "test", status: "passed", exitCode: 0 },
          { name: "typecheck", status: "passed", exitCode: 0 },
        ],
        architecture: { status, language: "typescript" },
      });
      if (status === "PASS") {
        expect(report).toMatchObject({ architecture: { findings: [] } });
      } else if (status === "FAIL") {
        expect(report).toMatchObject({ architecture: { findings: expect.arrayContaining([expect.objectContaining({
          ruleId: "HEX-001", severity: "CRITICAL",
          file: "src/domain/order.ts", relatedFile: "src/infrastructure/storage.ts",
        })]) } });
      } else {
        expect(report).toMatchObject({ architecture: { error: {
          code: "ARCHSENTINEL_ERROR", upstreamCode: "CONFIGURATION_FILE_NOT_FOUND",
        } } });
      }

      expect(JSON.parse(await readFile(reportPath(root), "utf8"))).toEqual(report);
      const latest = await client.callTool({ name: "latest_report", arguments: {} });
      expect(latest.isError).not.toBe(true);
      expect(latest.structuredContent).toEqual(result.structuredContent);
    } finally {
      await client.close();
    }
  }, 60_000);

  it("persists a dropped connection and reconnects only on the next request", async () => {
    const root = await prepareProject(["--require", processProbe, archsentinelMcp]);
    const hold = join(root, "hold-architecture-response");
    await writeFile(hold, "");
    const client = newClient();
    const transport = preflightTransport(root);
    let preflightPid: number | null = null;
    try {
      await client.connect(transport);
      preflightPid = transport.pid;
      const first = client.callTool(preflightCall);
      void first.catch(() => {});
      const failedPid = await waitForHeldResponse(root);
      process.kill(failedPid, "SIGKILL");
      const failure = await first;
      expect(failure.isError).toBe(true);
      expect(failure.structuredContent?.report).toMatchObject({
        version: 2, passed: false,
        results: [{ name: "test", status: "passed" }, { name: "typecheck", status: "passed" }],
        architecture: { status: "ERROR", error: { code: "TRANSPORT_ERROR" } },
      });
      expect(JSON.parse(await readFile(reportPath(root), "utf8"))).toEqual(failure.structuredContent?.report);
      expect(await observedPids(root)).toEqual([failedPid]);

      await rm(hold);
      const recovered = await client.callTool(preflightCall);
      expect(recovered.isError).toBe(false);
      expect(recovered.structuredContent?.report).toMatchObject({
        version: 2, passed: true, architecture: { status: "PASS", findings: [] },
      });
      expect(JSON.parse(await readFile(reportPath(root), "utf8"))).toEqual(recovered.structuredContent?.report);
      const pids = await observedPids(root);
      expect(pids).toEqual([failedPid, expect.any(Number)]);
      expect(new Set(pids).size).toBe(2);
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    } finally {
      await closeObservedClient(client, root, preflightPid);
    }
  }, 30_000);

  it("closes Preflight and ArchSentinel when the agent disconnects mid-check", async () => {
    const root = await prepareProject(["--require", processProbe, archsentinelMcp]);
    await writeFile(join(root, "hold-architecture-response"), "");
    const client = newClient();
    const transport = preflightTransport(root);
    let preflightPid: number | null = null;
    try {
      await client.connect(transport);
      preflightPid = transport.pid;
      if (preflightPid === null) throw new Error("Missing Preflight PID");
      const previous = await client.callTool({ name: "run_check", arguments: { name: "test" } });
      expect(previous.isError).toBe(false);
      const saved = await readFile(reportPath(root));

      const running = client.callTool(preflightCall);
      const rejected = expect(running).rejects.toThrow();
      const downstreamPid = await waitForHeldResponse(root);
      await client.close();
      await rejected;
      await expectTimeoutProcessesStopped({ parentPid: preflightPid, childPid: downstreamPid });
      expect(await observedPids(root)).toEqual([downstreamPid]);
      expect(await readFile(reportPath(root))).toEqual(saved);
    } finally {
      await closeObservedClient(client, root, preflightPid);
    }
  }, 30_000);
});

describe("versioned report persistence and CLI", () => {
  it.each([
    { status: "PASS", exit: 0, checkResult: architectureResponse("PASS"), detail: "(typescript, hexagonal)" },
    { status: "FAIL", exit: 1, checkResult: architectureResponse("FAIL"), detail: "HEX-001 src/domain/order.ts:7" },
    { status: "ERROR", exit: 1, checkResult: rejectedContract, detail: "ARCHSENTINEL_ERROR/CONFIGURATION_FILE_NOT_FOUND" },
  ])("persists and displays architecture $status through the CLI", async ({ status, exit, checkResult, detail }) => {
    const root = await newProject();
    const configPath = join(root, CONFIG_FILE);
    await writeFile(configPath, JSON.stringify(configFor({ scenario: { checkResult } })));

    const result = runCli(root, "check");
    expect(result.status).toBe(exit);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(`${status.padEnd(9)} architecture`);
    expect(result.stdout).toContain(detail);
    expect(result.stdout).not.toContain("private upstream");
    const text = await readFile(reportPath(root), "utf8");
    const report = JSON.parse(text);
    expect(report).toMatchObject({
      version: 2, passed: exit === 0,
      results: [{ name: "test", status: "passed" }], architecture: { status },
    });
    if (status === "FAIL") expect(report.architecture.findings).toEqual([finding]);
    expect(await loadLatestVersionedReport(root)).toEqual(report);

    await writeFile(configPath, JSON.stringify(legacyConfig({ test: command("test") })));
    const replay = runCli(root, "report");
    expect(replay.status).toBe(0);
    expect(replay.stdout).toBe(result.stdout);
    expect(replay.stderr).toBe("");
    expect(await readFile(reportPath(root), "utf8")).toBe(text);
  });

  it("saves a v2 NOT_SELECTED report for test without opening ArchSentinel", async () => {
    const root = await newProject();
    await writeFile(join(root, CONFIG_FILE), JSON.stringify(configFor({ executable: join(root, "missing.exe") })));

    const result = runCli(root, "test");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("NOT_SELECTED architecture");
    expect(await loadLatestVersionedReport(root)).toMatchObject({
      version: 2, passed: true, architecture: { status: "NOT_SELECTED" }, results: [{ name: "test" }],
    });
    expect(await readLog(root)).toEqual([{ method: "command", name: "test" }]);
  });

  it("saves a technical error when explicitly running only architecture", async () => {
    const root = await newProject();
    await writeFile(join(root, CONFIG_FILE), JSON.stringify(configFor({ executable: join(root, "missing.exe") })));

    const result = runCli(root, "check", "architecture");
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("TRANSPORT_ERROR:");
    expect(await loadLatestVersionedReport(root)).toMatchObject({
      version: 2, passed: false, results: [],
      architecture: { status: "ERROR", language: "typescript", error: { code: "TRANSPORT_ERROR" } },
    });
    await expect(stat(join(root, "requests.log"))).rejects.toHaveProperty("code", "ENOENT");
  });

  it("leaves a saved report intact when a CLI selection is invalid", async () => {
    const root = await newProject();
    await writeFile(join(root, CONFIG_FILE), JSON.stringify(configFor({ executable: join(root, "missing.exe") })));
    expect(runCli(root, "test").status).toBe(0);
    const previous = await readFile(reportPath(root));

    const invalid = runCli(root, "check", "test", "unknown");
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("Unknown checks: unknown");
    expect(await readFile(reportPath(root))).toEqual(previous);
    expect(await readLog(root)).toEqual([{ method: "command", name: "test" }]);
  });

  it("keeps a legacy v1 report readable after enabling v2, without migrating it", async () => {
    const root = await newProject();
    const configPath = join(root, CONFIG_FILE);
    await writeFile(configPath, JSON.stringify(legacyConfig({ architecture: command("architecture", 1) })));
    const original = runCli(root, "check", "architecture");
    expect(original.status).toBe(1);
    const previous = await readFile(reportPath(root));
    expect(await loadLatestReport(root)).toMatchObject({
      version: 1, passed: false, results: [{ name: "architecture", status: "failed", stdout: "architecture" }],
    });

    await writeFile(configPath, JSON.stringify(configFor()));
    const replay = runCli(root, "report");
    expect(replay.status).toBe(0);
    expect(replay.stdout).toBe(original.stdout);
    expect(await readFile(reportPath(root))).toEqual(previous);
    await expect(stat(join(root, "server.pid"))).rejects.toHaveProperty("code", "ENOENT");
  });

  const validV1: PreflightReport = {
    version: 1, root: ".", startedAt: "2026-11-30T10:00:00.000Z", finishedAt: "2026-11-30T10:00:01.000Z",
    passed: true,
    results: [{ name: "test", status: "passed", exitCode: 0, durationMs: 10, stdout: "", stderr: "" }],
  };
  const validV2: PreflightReportV2 = { ...validV1, version: 2, architecture: { status: "NOT_SELECTED" } };
  const { architecture: style, ...completed } = architectureResponse("FAIL").structuredContent;
  const architectureFail = { ...completed, style, language: "typescript" };

  it.each([
    { label: "malformed JSON", contents: '{"version": 2,', message: "expected valid JSON" },
    { label: "missing version", contents: "{}", message: "Unsupported preflight report version" },
    { label: "unsupported version", contents: JSON.stringify({ ...validV1, version: 3 }), message: "Unsupported preflight report version" },
    { label: "string version", contents: JSON.stringify({ ...validV1, version: "1" }), message: "Unsupported preflight report version" },
    { label: "incomplete v1", contents: JSON.stringify({ version: 1, passed: true }), message: "version 1 schema" },
    { label: "v1 with native architecture", contents: JSON.stringify({ ...validV2, version: 1 }), message: "version 1 schema" },
    { label: "v2 without architecture", contents: JSON.stringify({ ...validV1, version: 2 }), message: "architecture" },
    { label: "unknown architecture status", contents: JSON.stringify({ ...validV2, architecture: { status: "UNKNOWN" } }), message: "architecture.status" },
    { label: "contradictory gate", contents: JSON.stringify({ ...validV2, architecture: architectureFail }), message: "passed does not match" },
    { label: "inconsistent findings", contents: JSON.stringify({ ...validV2, passed: false, architecture: { ...architectureFail, findings: [] } }), message: "architecture.summary" },
    { label: "scope in a static report", contents: JSON.stringify({ ...validV2, passed: false, architecture: { ...architectureFail, scope: {} } }), message: "architecture" },
  ])("rejects $label without rewriting it", async ({ contents, message }) => {
    const root = await newProject();
    await mkdir(join(root, ".agentic-preflight"));
    await writeFile(reportPath(root), contents);
    const result = runCli(root, "report");

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
    expect(await readFile(reportPath(root), "utf8")).toBe(contents);
  });

  it("does not overwrite a valid report when asked to persist an invalid one", async () => {
    const root = await newProject();
    await saveReport(root, validV2);
    const previous = await readFile(reportPath(root));
    await expect(saveReport(root, { ...validV2, passed: false })).rejects.toThrow("passed does not match");
    expect(await readFile(reportPath(root))).toEqual(previous);
  });
});
