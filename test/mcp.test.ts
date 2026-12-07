import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CONFIG_FILE } from "../src/config.js";
import type { CheckDefinition } from "../src/types.js";

const clients: Client[] = [];
const roots: string[] = [];
const fixture = fileURLToPath(new URL("./fixtures/archsentinel-mcp-stdio.mjs", import.meta.url));

afterEach(async () => {
  try {
    await Promise.all(clients.splice(0).map((client) => client.close()));
  } finally {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  }
});

async function newProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "agentic-preflight-mcp-"));
  roots.push(root);
  return realpath(root);
}

async function connect(root: string): Promise<Client> {
  const client = new Client({ name: "integration-test", version: "1.0.0" });
  clients.push(client);
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [resolve("dist/cli.js"), "mcp"],
    cwd: root,
  }));
  return client;
}

async function configureArchitecture(root: string, {
  checks = {},
  languageResult,
  checkResult,
  initResult,
  stallOn,
  expanded = false,
  allowSemantic = false,
  missingExecutable = false,
}: {
  checks?: Record<string, CheckDefinition>;
  languageResult?: object;
  checkResult?: object;
  initResult?: object;
  stallOn?: "archsentinel_check" | "archsentinel_init";
  expanded?: boolean;
  allowSemantic?: boolean;
  missingExecutable?: boolean;
} = {}): Promise<void> {
  const property = { type: "string", minLength: 1 };
  const tool = (name: string, properties: object) => ({
    name, inputSchema: { type: "object", properties, additionalProperties: false },
  });
  const optionalFlags = expanded
    ? { changed: { type: "boolean" }, base: property, semantic: { type: "boolean" } }
    : {};
  const scenario = {
    tools: [
      tool("archsentinel_list_languages", {}),
      tool("archsentinel_check", { project_root: property, language: property, ...optionalFlags }),
      tool("archsentinel_init", { project_root: property }),
    ],
    languageResult,
    checkResult,
    initResult,
    stallOn,
  };
  const command = missingExecutable ? join(root, "missing.exe") : process.execPath;
  await writeFile(join(root, CONFIG_FILE), JSON.stringify({
    version: 2,
    checks,
    architecture: {
      command,
      args: [fixture, JSON.stringify(scenario)],
      language: "typescript",
      allowSemantic,
    },
    security: { allowedExecutables: [...new Set([process.execPath, command])], maxTimeoutMs: 2_500 },
  }));
}

const listCall = { name: "archsentinel_list_languages", arguments: {} };
const summary = {
  files: 2, assignedFiles: 2, unassignedFiles: 0, dependencies: 1,
  critical: 0, major: 0, minor: 0, info: 0,
};
const pass = { status: "PASS", architecture: "hexagonal", summary, findings: [] };

async function readToolCalls(root: string) {
  const log = await readFile(join(root, "requests.log"), "utf8");
  return log.trimEnd().split("\n").map((line) => JSON.parse(line))
    .filter(({ method }) => method === "tools/call").map(({ params }) => params);
}

async function expectClosed(root: string) {
  const pid = Number(await readFile(join(root, "server.pid"), "utf8"));
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
}

describe("MCP server", () => {
  it("lists and executes allowlisted checks over stdio", async () => {
    const root = await newProject();
    await writeFile(
      join(root, CONFIG_FILE),
      JSON.stringify({
        version: 1,
        checks: {
          smoke: {
            command: process.execPath,
            args: ["-e", "process.stdout.write('ready')"],
            description: "Smoke test",
          },
        },
        security: {
          allowedExecutables: [process.execPath],
          maxTimeoutMs: 5000,
        },
      }),
    );

    const client = await connect(root);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain("run_preflight");
    const configured = await client.callTool({ name: "list_checks", arguments: {} });
    expect(configured.structuredContent).toEqual({ checks: [{
      name: "smoke", description: "Smoke test", command: process.execPath,
      args: ["-e", "process.stdout.write('ready')"],
    }] });

    const result = await client.callTool({
      name: "run_check",
      arguments: { name: "smoke" },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      report: { version: 1, passed: true, results: [{ name: "smoke", stdout: "ready" }] },
    });
    expect(result.structuredContent?.report).not.toHaveProperty("architecture");
    const latest = await client.callTool({ name: "latest_report", arguments: {} });
    expect(latest.isError).not.toBe(true);
    expect(latest.structuredContent).toEqual(result.structuredContent);

    const lookup = await client.callTool({ name: "archsentinel_list_languages", arguments: {} });
    expect(lookup.isError).toBe(true);
    expect(lookup.content).toEqual([{
      type: "text",
      text: "Native architecture is not configured for this project.",
    }]);

    const diagnosis = await client.callTool({ name: "archsentinel_check", arguments: { language: "python" } });
    expect(diagnosis.isError).toBe(true);
    expect(diagnosis.structuredContent).toBeUndefined();
    expect(diagnosis.content).toEqual(lookup.content);

    const initialized = await client.callTool({ name: "archsentinel_init", arguments: {} });
    expect(initialized.isError).toBe(true);
    expect(initialized.structuredContent).toBeUndefined();
    expect(initialized.content).toEqual(lookup.content);
    await expect(stat(join(root, "architecture.yaml"))).rejects.toHaveProperty("code", "ENOENT");
    await expect(stat(join(root, "server.pid"))).rejects.toHaveProperty("code", "ENOENT");
  });

  it("runs a version 1 architecture check as a command and preserves its diagnostics", async () => {
    const root = await newProject();
    const architecture = {
      command: process.execPath,
      args: ["-e", "process.stdout.write('{\"status\":\"PASS\"}'); process.stderr.write('legacy diagnostic'); process.exitCode = 2"],
      description: "Legacy architecture check",
    };
    await writeFile(join(root, CONFIG_FILE), JSON.stringify({
      version: 1,
      checks: {
        test: { command: process.execPath, args: ["-e", "process.stdout.write('tests passed')"] },
        architecture,
      },
      security: { allowedExecutables: [process.execPath], maxTimeoutMs: 5_000 },
    }));

    const client = await connect(root);
    const listed = await client.callTool({ name: "list_checks", arguments: {} });
    expect(listed.structuredContent).toEqual({ checks: [
      { name: "test", description: "", command: process.execPath, args: ["-e", "process.stdout.write('tests passed')"] },
      { name: "architecture", ...architecture },
    ] });

    const diagnostic = {
      name: "architecture", status: "failed", exitCode: 2,
      stdout: '{"status":"PASS"}', stderr: "legacy diagnostic",
    };
    const combined = await client.callTool({ name: "run_preflight", arguments: {} });
    expect(combined.isError).toBe(true);
    expect(combined.structuredContent).toMatchObject({ report: {
      version: 1, passed: false,
      results: [{ name: "test", status: "passed", exitCode: 0 }, diagnostic],
    } });
    expect(combined.structuredContent?.report).not.toHaveProperty("architecture");

    const isolated = await client.callTool({ name: "run_check", arguments: { name: "architecture" } });
    expect(isolated.isError).toBe(true);
    expect(isolated.structuredContent).toMatchObject({
      report: { version: 1, passed: false, results: [diagnostic] },
    });
    expect(isolated.structuredContent?.report).not.toHaveProperty("architecture");
    const stored = JSON.parse(await readFile(join(root, ".agentic-preflight", "latest-report.json"), "utf8"));
    expect(isolated.structuredContent).toEqual({ report: stored });
    const latest = await client.callTool({ name: "latest_report", arguments: {} });
    expect(latest.isError).not.toBe(true);
    expect(latest.structuredContent).toEqual({ report: stored });
    await expect(stat(join(root, "server.pid"))).rejects.toHaveProperty("code", "ENOENT");
  });

  it("proxies only the languages advertised by the configured stdio server", async () => {
    const root = await newProject();
    const languages = ["python", "fixture-language", "typescript"];
    await configureArchitecture(root, { languageResult: { content: [], structuredContent: { languages } } });
    const client = await connect(root);

    const { tools } = await client.listTools();
    expect(tools.filter(({ name }) => name.startsWith("archsentinel_")).map(({ name }) => name))
      .toEqual(["archsentinel_list_languages", "archsentinel_check", "archsentinel_init"]);
    expect(tools.find(({ name }) => name === "archsentinel_list_languages")).toMatchObject({
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false },
    });
    const pidPath = join(root, "server.pid");
    await expect(stat(pidPath)).rejects.toHaveProperty("code", "ENOENT");

    const reportDir = join(root, ".agentic-preflight");
    await mkdir(reportDir);
    const reportPath = join(reportDir, "latest-report.json");
    const previousReport = '{"version":1,"passed":false}\n';
    await writeFile(reportPath, previousReport);

    const result = await client.callTool({ name: "archsentinel_list_languages", arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ languages });
    expect(await readToolCalls(root)).toEqual([listCall]);
    await expectClosed(root);

    expect(await readFile(reportPath, "utf8")).toBe(previousReport);
  });

  it("rejects unexpected tool arguments without launching ArchSentinel", async () => {
    const root = await newProject();
    await configureArchitecture(root);
    const client = await connect(root);

    const result = await client.callTool({
      name: "archsentinel_list_languages",
      arguments: { project_root: root, command: process.execPath },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Input validation error");
    await expect(stat(join(root, "server.pid"))).rejects.toHaveProperty("code", "ENOENT");
  });

  it("does not use text as a fallback for an invalid upstream listing", async () => {
    const root = await newProject();
    await configureArchitecture(root, {
      languageResult: {
        content: [{ type: "text", text: '{"languages":["not-from-structured-content"]}' }],
      },
    });
    const client = await connect(root);

    const result = await client.callTool({ name: "archsentinel_list_languages", arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([{
      type: "text",
      text: "ArchSentinel returned an invalid list of languages.",
    }]);
    await expect(stat(join(root, ".agentic-preflight", "latest-report.json")))
      .rejects.toHaveProperty("code", "ENOENT");
  });
});

describe("MCP preflight with native architecture", () => {
  const reportPath = (root: string) => join(root, ".agentic-preflight", "latest-report.json");
  const testCommand = {
    command: process.execPath,
    args: ["-e", "process.stdout.write('command ran')"],
  };
  const finding = {
    ruleId: "HEX-001", severity: "CRITICAL", title: "Forbidden dependency",
    message: "Domain depends on infrastructure.", file: "src/domain/order.ts", evidence: "dependency",
  };
  const fail = { ...pass, status: "FAIL", summary: { ...summary, critical: 1 }, findings: [finding] };
  const checkCall = (root: string) => ({
    name: "archsentinel_check",
    arguments: { project_root: root, language: "typescript" },
  });

  it("lists native architecture alongside the unchanged command entries without starting processes", async () => {
    const root = await newProject();
    await configureArchitecture(root, { checks: { test: testCommand } });
    const client = await connect(root);
    const result = await client.callTool({ name: "list_checks", arguments: {} });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ checks: [
      { name: "test", description: "", ...testCommand },
      { name: "architecture", description: expect.any(String), kind: "architecture" },
    ] });
    await expect(stat(join(root, "server.pid"))).rejects.toHaveProperty("code", "ENOENT");
    await expect(stat(reportPath(root))).rejects.toHaveProperty("code", "ENOENT");
  });

  it.each([
    { status: "PASS", checkResult: { content: [], structuredContent: pass }, args: {} },
    { status: "FAIL", checkResult: { content: [], structuredContent: fail }, args: { checks: [] } },
    { status: "ERROR", checkResult: { content: [] }, args: { checks: ["architecture", "test", "architecture"] } },
  ])("returns and persists $status for the combined run", async ({ status, checkResult, args }) => {
    const root = await newProject();
    await configureArchitecture(root, { checks: { test: testCommand }, checkResult });
    const client = await connect(root);
    const result = await client.callTool({ name: "run_preflight", arguments: args });
    const stored = await readFile(reportPath(root), "utf8");
    const report = JSON.parse(stored);

    expect(result.isError).toBe(status !== "PASS");
    expect(result.structuredContent).toEqual({ report });
    expect(result.content).toEqual([{ type: "text", text: stored.trimEnd() }]);
    expect(report).toMatchObject({
      version: 2, passed: status === "PASS",
      results: [{ name: "test", status: "passed", stdout: "command ran" }],
      architecture: { status, language: "typescript" },
    });
    if (status === "FAIL") expect(report.architecture.findings).toEqual([finding]);
    if (status === "ERROR") expect(report.architecture.error.code).toBe("INVALID_RESPONSE");
    await expectClosed(root);
    expect(await readToolCalls(root)).toEqual([listCall, checkCall(root)]);

    await rm(join(root, CONFIG_FILE));
    const latest = await client.callTool({ name: "latest_report", arguments: {} });
    expect(latest.isError).not.toBe(true);
    expect(latest.structuredContent).toEqual(result.structuredContent);
    expect(latest.content).toEqual(result.content);
    expect(await readFile(reportPath(root), "utf8")).toBe(stored);
    expect(await readToolCalls(root)).toEqual([listCall, checkCall(root)]);
  });

  it("runs a single command or only architecture via run_check without adding other checks", async () => {
    const root = await newProject();
    await configureArchitecture(root, { checks: { test: testCommand }, checkResult: { content: [], structuredContent: fail } });
    const client = await connect(root);
    const command = await client.callTool({ name: "run_check", arguments: { name: "test" } });
    expect(command.isError).toBe(false);
    expect(command.structuredContent).toMatchObject({
      report: { version: 2, results: [{ name: "test" }], architecture: { status: "NOT_SELECTED" } },
    });
    await expect(stat(join(root, "server.pid"))).rejects.toHaveProperty("code", "ENOENT");

    const architecture = await client.callTool({ name: "run_check", arguments: { name: "architecture" } });
    expect(architecture.isError).toBe(true);
    expect(architecture.structuredContent).toMatchObject({
      report: { version: 2, passed: false, results: [], architecture: { status: "FAIL" } },
    });
    expect(await readToolCalls(root)).toEqual([listCall, checkCall(root)]);
    const stored = await readFile(reportPath(root), "utf8");
    expect(architecture.structuredContent).toEqual({ report: JSON.parse(stored) });

    for (const name of ["archsentinel_list_languages", "archsentinel_check", "archsentinel_init"]) {
      expect((await client.callTool({ name, arguments: {} })).isError).not.toBe(true);
      expect(await readFile(reportPath(root), "utf8")).toBe(stored);
    }
  });

  it("rejects unknown selections without starting processes or replacing the prior report", async () => {
    const root = await newProject();
    const marker = {
      command: process.execPath,
      args: ["-e", "require('node:fs').writeFileSync('command.ran', '')"],
    };
    await configureArchitecture(root, { checks: { test: marker } });
    const client = await connect(root);
    await client.callTool({ name: "run_check", arguments: { name: "test" } });
    const stored = await readFile(reportPath(root), "utf8");
    await rm(join(root, "command.ran"));

    const result = await client.callTool({
      name: "run_preflight", arguments: { checks: ["test", "architecture", "missing"] },
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "Unknown checks: missing" }]);
    expect(result.structuredContent).toBeUndefined();
    expect(await readFile(reportPath(root), "utf8")).toBe(stored);
    await expect(stat(join(root, "command.ran"))).rejects.toHaveProperty("code", "ENOENT");
    await expect(stat(join(root, "server.pid"))).rejects.toHaveProperty("code", "ENOENT");
  });

  it("leaves the previous report intact when a running MCP request is cancelled", async () => {
    const root = await newProject();
    await configureArchitecture(root, { checks: { test: testCommand }, stallOn: "archsentinel_check" });
    const client = await connect(root);
    await client.callTool({ name: "run_check", arguments: { name: "test" } });
    const stored = await readFile(reportPath(root), "utf8");
    const controller = new AbortController();
    const running = client.callTool({ name: "run_preflight", arguments: {} }, { signal: controller.signal });
    const rejected = expect(running).rejects.toThrow();

    try {
      await expect.poll(() => readToolCalls(root), { timeout: 2_000 }).toEqual([listCall, checkCall(root)]);
    } finally {
      controller.abort();
      await rejected;
    }
    await expect.poll(async () => {
      const pid = Number(await readFile(join(root, "server.pid"), "utf8"));
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        return true;
      }
    }, { timeout: 1_500 }).toBe(true);
    expect(await readFile(reportPath(root), "utf8")).toBe(stored);
  });

  it("rejects an invalid saved report without changing it", async () => {
    const root = await newProject();
    await mkdir(join(root, ".agentic-preflight"));
    const invalid = '{"version":2,"passed":true}\n';
    await writeFile(reportPath(root), invalid);
    const client = await connect(root);
    const result = await client.callTool({ name: "latest_report", arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(JSON.stringify(result.content)).toContain("Invalid preflight report");
    expect(await readFile(reportPath(root), "utf8")).toBe(invalid);
  });
});

describe("MCP architecture init proxy", () => {
  const init = { name: "archsentinel_init", arguments: {} };
  const initCall = (root: string) => ({ name: init.name, arguments: { project_root: root } });

  it("creates the contract only on explicit init, without running checks or saving a report", async () => {
    const root = await newProject();
    await configureArchitecture(root, { checkResult: { content: [], structuredContent: pass } });
    const client = await connect(root);
    const contract = join(root, "architecture.yaml");

    const { tools } = await client.listTools();
    expect(tools.find(({ name }) => name === init.name)).toMatchObject({
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    });
    await expect(stat(join(root, "server.pid"))).rejects.toHaveProperty("code", "ENOENT");
    for (const call of [listCall, { name: "archsentinel_check", arguments: {} }]) {
      expect((await client.callTool(call)).isError).not.toBe(true);
      await expect(stat(contract)).rejects.toHaveProperty("code", "ENOENT");
    }
    const callsBeforeInit = await readToolCalls(root);
    const result = await client.callTool(init);

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ result: "created" });
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.structuredContent, null, 2) }]);
    expect(await readFile(contract, "utf8")).toBe("version: 1\n");
    expect(await readToolCalls(root)).toEqual([...callsBeforeInit, initCall(root)]);
    await expectClosed(root);
    await expect(stat(join(root, ".agentic-preflight"))).rejects.toHaveProperty("code", "ENOENT");
  });

  it("returns already-exists and preserves both the existing contract and report byte for byte", async () => {
    const root = await newProject();
    await configureArchitecture(root);
    const contract = join(root, "architecture.yaml");
    const original = Buffer.from("\uFEFF# Contrato existente\r\nversion: 1\r\n");
    await writeFile(contract, original);
    const reportDir = join(root, ".agentic-preflight");
    await mkdir(reportDir);
    const reportPath = join(reportDir, "latest-report.json");
    const report = Buffer.from('{\r\n  "version": 1, "passed": true\r\n}\r\n');
    await writeFile(reportPath, report);
    const client = await connect(root);
    const result = await client.callTool(init);

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ result: "already-exists" });
    expect(await readFile(contract)).toEqual(original);
    expect(await readFile(reportPath)).toEqual(report);
    expect(await readToolCalls(root)).toEqual([initCall(root)]);
    await expectClosed(root);
  });

  it("rejects launch and path overrides without starting ArchSentinel", async () => {
    const root = await newProject();
    await configureArchitecture(root);
    const client = await connect(root);
    const result = await client.callTool({
      name: init.name,
      arguments: { project_root: root, command: process.execPath, args: [], env: {}, force: true },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Input validation error");
    await expect(stat(join(root, "server.pid"))).rejects.toHaveProperty("code", "ENOENT");
    await expect(stat(join(root, "architecture.yaml"))).rejects.toHaveProperty("code", "ENOENT");
  });

  it.each([
    {
      label: "text-only success",
      initResult: { content: [{ type: "text", text: '{"result":"created"}' }] },
      message: "ArchSentinel returned an invalid MCP init result.",
    },
    {
      label: "unknown structured result",
      initResult: { content: [], structuredContent: { result: "overwritten" } },
      message: "ArchSentinel returned an invalid MCP init result.",
    },
    {
      label: "upstream tool error claiming success",
      initResult: {
        isError: true,
        content: [{ type: "text", text: "private upstream diagnostic" }],
        structuredContent: { result: "created" },
      },
      message: "ArchSentinel could not initialize architecture.yaml.",
    },
  ])("rejects $label without forwarding raw data", async ({ initResult, message }) => {
    const root = await newProject();
    await configureArchitecture(root, { initResult });
    const client = await connect(root);
    const result = await client.callTool(init);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([{ type: "text", text: message }]);
    expect(await readToolCalls(root)).toEqual([initCall(root)]);
    await expectClosed(root);
  });

  it("closes a timed-out init without retrying", async () => {
    const root = await newProject();
    await configureArchitecture(root, { stallOn: init.name });
    const client = await connect(root);
    const result = await client.callTool(init);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([{ type: "text", text: "ArchSentinel initialization timed out." }]);
    expect(await readToolCalls(root)).toEqual([initCall(root)]);
    await expectClosed(root);
  }, 10_000);
});

describe("MCP architecture check proxy", () => {
  it("uses the configured project and default language on a static-only server", async () => {
    const root = await newProject();
    await configureArchitecture(root, { checkResult: { content: [], structuredContent: pass } });
    const client = await connect(root);

    const { tools } = await client.listTools();
    expect(tools.find(({ name }) => name === "archsentinel_check")).toMatchObject({
      inputSchema: {
        type: "object",
        properties: {
          language: { type: "string", minLength: 1 }, changed: { type: "boolean" },
          base: { type: "string", minLength: 1 }, semantic: { type: "boolean" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    });
    const result = await client.callTool({
      name: "archsentinel_check",
      arguments: { changed: false, semantic: false },
    });

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({
      status: "PASS", language: "typescript", style: "hexagonal", summary, findings: [],
    });
    expect(await readToolCalls(root)).toEqual([
      listCall,
      { name: "archsentinel_check", arguments: { project_root: root, language: "typescript" } },
    ]);
    await expectClosed(root);
    await expect(stat(join(root, ".agentic-preflight"))).rejects.toHaveProperty("code", "ENOENT");
  });

  it("preserves findings and the previous report when the analysis returns FAIL", async () => {
    const root = await newProject();
    const finding = {
      ruleId: "HEX-001", severity: "CRITICAL", title: "Forbidden dependency",
      file: "src/domain/order.ts", message: "Domain depends on infrastructure.", evidence: "dependency",
    };
    const fail = { ...pass, status: "FAIL", summary: { ...summary, critical: 1 }, findings: [finding] };
    await configureArchitecture(root, { checkResult: { content: [], structuredContent: fail } });
    const reportDir = join(root, ".agentic-preflight");
    await mkdir(reportDir);
    const reportPath = join(reportDir, "latest-report.json");
    const previousReport = Buffer.from('{\r\n  "version": 1, "passed": true\r\n}\r\n');
    await writeFile(reportPath, previousReport);

    const client = await connect(root);
    const result = await client.callTool({ name: "archsentinel_check", arguments: {} });
    const expected = {
      status: "FAIL", language: "typescript", style: "hexagonal", summary: fail.summary, findings: [finding],
    };

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual(expected);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.structuredContent, null, 2) }]);
    expect(await readFile(reportPath)).toEqual(previousReport);
    await expectClosed(root);
  });

  it("forwards an advertised language override, Git base and authorized semantic review", async () => {
    const root = await newProject();
    const scope = { mode: "changed", base: "develop", comparisonCommit: "abc", changedFiles: ["order.py"] };
    const semanticReview = { reviewedFiles: 1, confidenceThreshold: 0.8, discardedFindings: 0 };
    await configureArchitecture(root, {
      expanded: true,
      allowSemantic: true,
      languageResult: { content: [], structuredContent: { languages: ["python"] } },
      checkResult: { content: [], structuredContent: { ...pass, scope, semanticReview } },
    });
    const client = await connect(root);
    const args = { language: "python", base: "develop", semantic: true };
    const result = await client.callTool({ name: "archsentinel_check", arguments: args });

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ status: "PASS", language: "python", scope, semanticReview });
    expect(await readToolCalls(root)).toEqual([
      listCall,
      { name: "archsentinel_check", arguments: { project_root: root, ...args } },
    ]);
  });

  it("forwards changed without requiring a base or enabling semantic review by default", async () => {
    const root = await newProject();
    const scope = { mode: "changed", base: "HEAD", comparisonCommit: "abc", changedFiles: [] };
    await configureArchitecture(root, {
      expanded: true,
      allowSemantic: true,
      checkResult: { content: [], structuredContent: { ...pass, scope } },
    });
    const client = await connect(root);
    const result = await client.callTool({ name: "archsentinel_check", arguments: { changed: true } });

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ status: "PASS", language: "typescript", scope });
    expect(await readToolCalls(root)).toEqual([
      listCall,
      { name: "archsentinel_check", arguments: { project_root: root, language: "typescript", changed: true } },
    ]);
  });

  it.each([
    { args: { changed: true }, expanded: false, allowSemantic: false, calls: [] },
    { args: { base: "develop" }, expanded: false, allowSemantic: false, calls: [] },
    { args: { semantic: true }, expanded: false, allowSemantic: true, calls: [] },
    { args: { semantic: true }, expanded: true, allowSemantic: false, calls: [] },
    { args: { language: "unknown" }, expanded: true, allowSemantic: false, calls: [listCall] },
  ])("rejects $args without invoking the downstream check (expanded: $expanded)", async ({
    args, expanded, allowSemantic, calls,
  }) => {
    const root = await newProject();
    await configureArchitecture(root, { expanded, allowSemantic });
    const client = await connect(root);
    const result = await client.callTool({ name: "archsentinel_check", arguments: args });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      status: "ERROR", language: args.language ?? "typescript", error: { code: "UNSUPPORTED_OPTION" },
    });
    expect(await readToolCalls(root)).toEqual(calls);
    await expectClosed(root);
  });

  it("rejects invalid types and launch overrides before opening the downstream session", async () => {
    const root = await newProject();
    await configureArchitecture(root);
    const client = await connect(root);
    for (const args of [
      { project_root: root, command: process.execPath, args: [], env: {} },
      { language: "" }, { changed: "true" }, { base: "" }, { semantic: 1 },
    ]) {
      const result = await client.callTool({ name: "archsentinel_check", arguments: args });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(JSON.stringify(result.content)).toContain("Input validation error");
    }
    await expect(stat(join(root, "server.pid"))).rejects.toHaveProperty("code", "ENOENT");
  });

  it("returns a sanitized structured error for an upstream failure", async () => {
    const root = await newProject();
    await configureArchitecture(root, {
      checkResult: {
        isError: true,
        content: [{ type: "text", text: "private upstream output" }],
        structuredContent: {
          status: "ERROR",
          error: {
            type: "configuration", code: "CONFIGURATION_FILE_NOT_FOUND",
            message: "private upstream diagnostic", path: `${root}/private/architecture.yaml`,
          },
        },
      },
    });
    const client = await connect(root);
    const result = await client.callTool({ name: "archsentinel_check", arguments: {} });
    const expected = {
      status: "ERROR", language: "typescript",
      error: {
        code: "ARCHSENTINEL_ERROR", upstreamCode: "CONFIGURATION_FILE_NOT_FOUND",
        message: "ArchSentinel could not find architecture.yaml.",
      },
    };

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(expected);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.structuredContent, null, 2) }]);
    await expectClosed(root);
    await expect(stat(join(root, ".agentic-preflight"))).rejects.toHaveProperty("code", "ENOENT");
  });

  it("returns a structured transport error when a configured executable cannot start", async () => {
    const root = await newProject();
    await configureArchitecture(root, { missingExecutable: true });
    const client = await connect(root);
    const result = await client.callTool({ name: "archsentinel_check", arguments: {} });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      status: "ERROR", language: "typescript", error: { code: "TRANSPORT_ERROR" },
    });
    expect(JSON.stringify(result)).not.toContain("missing.exe");
    await expect(stat(join(root, "server.pid"))).rejects.toHaveProperty("code", "ENOENT");
  });
});
