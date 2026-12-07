import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ArchitectureCheckRequest } from "../src/architecture/client-types.js";
import { openConfiguredArchitectureSession } from "../src/architecture/configured-session.js";
import { openArchitectureStdioSession } from "../src/architecture/stdio-session.js";
import { CONFIG_FILE, loadVersionedConfig } from "../src/config.js";

const fixture = fileURLToPath(new URL("./fixtures/archsentinel-mcp-stdio.mjs", import.meta.url));
const property = { type: "string", minLength: 1 };
function tool(name: string, properties: Record<string, unknown>, extra = {}) {
  return {
    name,
    inputSchema: {
      type: "object",
      properties,
      additionalProperties: false,
      $schema: "https://json-schema.org/draft/2020-12/schema",
      ...extra,
    },
  };
}

const languages = tool("archsentinel_list_languages", {});
const baseCheck = { project_root: property, language: property };
const check = tool("archsentinel_check", baseCheck);
const init = tool("archsentinel_init", { project_root: property });
const stableTools = [languages, check, init];
const expandedCheck = tool("archsentinel_check", {
  ...baseCheck,
  changed: { type: "boolean" },
  base: property,
  semantic: { type: "boolean" },
});
const expandedTools = [languages, expandedCheck, init];

interface Scenario {
  tools?: typeof stableTools;
  noTools?: boolean;
  pages?: boolean;
  protocolVersion?: string;
  languageResult?: object;
  checkResult?: object;
  exitOnCheck?: boolean;
  stallOn?: "initialize" | "tools/list" | "archsentinel_list_languages" | "archsentinel_check";
  pageDelayMs?: number;
  resistClose?: boolean;
  environmentProbe?: Record<string, string>;
  extraArgument?: string;
}

async function readServerPid(root: string): Promise<number> {
  const pid = Number(await readFile(join(root, "server.pid"), "utf8"));
  if (!Number.isInteger(pid) || pid <= 0) throw new Error("Invalid fixture server PID");
  return pid;
}

function serverHasStopped(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    throw error;
  }
}

async function waitForFixtureRequest(root: string, marker: string): Promise<number> {
  await expect.poll(async () => {
    const log = await readFile(join(root, "requests.log"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return log.includes(marker);
  }, { interval: 25, timeout: 2_500 }).toBe(true);
  return readServerPid(root);
}

async function discover(
  scenario: Scenario,
  invocation?: { request: ArchitectureCheckRequest; allowSemantic?: boolean },
  timeoutMs?: number,
) {
  const root = await mkdtemp(join(tmpdir(), "agentic-preflight-arch-stdio-"));
  let pid: number | undefined;
  try {
    const session = await openArchitectureStdioSession({
      command: process.execPath,
      args: [fixture, JSON.stringify(scenario)],
      root,
      allowSemantic: invocation?.allowSemantic ?? false,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    let outcome;
    pid = await readServerPid(root);
    let stoppedAfterCheck: boolean | undefined;
    if (session.ok) {
      try {
        if (invocation) {
          outcome = await session.value.check(invocation.request);
          stoppedAfterCheck = serverHasStopped(pid);
        }
      } finally {
        const closing = session.value.close();
        expect(session.value.close()).toBe(closing);
        expect(await closing).toMatchObject({ ok: true });
      }
    }
    expect(serverHasStopped(pid)).toBe(true);

    const entries = (await readFile(join(root, "requests.log"), "utf8")).trimEnd().split("\n")
      .map((line) => JSON.parse(line) as { method: string; params?: unknown });
    const requests = entries.map(({ method }) => method);
    const calls = entries.filter(({ method }) => method === "tools/call").map(({ params }) => params);
    return { session, requests, calls, outcome, root, stoppedAfterCheck };
  } finally {
    // Don't leak the deliberately uncooperative fixture if a cleanup assertion fails.
    if (pid !== undefined && !serverHasStopped(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    await rm(root, { recursive: true, force: true });
  }
}

describe("ArchSentinel stdio discovery", () => {
  it("negotiates the stable tool contract without invoking a tool", async () => {
    const { session, requests } = await discover({ tools: stableTools });
    expect(session).toMatchObject({
      ok: true,
      value: { capabilities: { supportsChanged: false, supportsBase: false, supportsSemantic: false } },
    });
    expect(requests).toEqual(["initialize", "notifications/initialized", "tools/list"]);
  });

  it("discovers the additional develop options across pages with the same server version", async () => {
    const { session, requests } = await discover({
      tools: [...expandedTools, tool("unrelated", {})],
      pages: true,
    });
    expect(session).toMatchObject({
      ok: true,
      value: { capabilities: { supportsChanged: true, supportsBase: true, supportsSemantic: true } },
    });
    expect(requests).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/list"]);
  });

  it("does not infer optional capabilities from open properties or incorrectly typed options", async () => {
    const misleading = tool("archsentinel_check", {
      ...baseCheck,
      changed: property,
      semantic: { type: "boolean", const: false },
    }, { additionalProperties: true });
    const { session } = await discover({ tools: [languages, misleading, init] });
    expect(session).toMatchObject({
      ok: true,
      value: { capabilities: { supportsChanged: false, supportsBase: false, supportsSemantic: false } },
    });
  });

  it("does not resolve a bare executable through PATH", async () => {
    const session = await openArchitectureStdioSession({
      command: "node",
      args: [],
      root: tmpdir(),
    });
    expect(session).toMatchObject({ ok: false, error: { code: "TRANSPORT_ERROR" } });
  });

  it.each([
    ["missing tool", [languages, check]],
    ["duplicate tool", [...stableTools, check]],
    ["missing language argument", [languages, tool("archsentinel_check", { project_root: property }), init]],
    ["unknown required argument", [
      languages,
      tool("archsentinel_check", { ...baseCheck, extra: property }, { required: ["extra"] }),
      init,
    ]],
    ["incompatible constraint", [
      languages,
      tool("archsentinel_check", { ...baseCheck, language: { ...property, maxLength: 1 } }),
      init,
    ]],
  ])("rejects a %s before making any tool call", async (_label, tools) => {
    const { session, requests } = await discover({ tools });
    expect(session).toMatchObject({ ok: false, error: { code: "INCOMPATIBLE_SERVER" } });
    expect(requests).toEqual(["initialize", "notifications/initialized", "tools/list"]);
  });

  it("does not request the tool list from a server without the capability", async () => {
    const { session, requests } = await discover({ noTools: true });
    expect(session).toMatchObject({ ok: false, error: { code: "INCOMPATIBLE_SERVER" } });
    expect(requests).toEqual(["initialize", "notifications/initialized"]);
  });

  it("rejects an unsupported protocol revision during negotiation", async () => {
    const { session, requests } = await discover({ protocolVersion: "1900-01-01" });
    expect(session).toMatchObject({ ok: false, error: { code: "INCOMPATIBLE_SERVER" } });
    expect(requests).toEqual(["initialize"]);
  });

  it("distinguishes a missing executable from an incompatible server", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentic-preflight-arch-launch-"));
    try {
      const session = await openArchitectureStdioSession({
        command: join(root, "absent.exe"),
        args: [],
        root,
      });
      expect(session).toMatchObject({ ok: false, error: { code: "TRANSPORT_ERROR" } });
      expect(JSON.stringify(session)).not.toContain(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("ArchSentinel check over stdio", () => {
  const request = { language: "typescript" };
  const listCall = { name: "archsentinel_list_languages", arguments: {} };
  const report = {
    status: "PASS",
    architecture: "hexagonal",
    summary: {
      files: 1, assignedFiles: 1, unassignedFiles: 0, dependencies: 0,
      critical: 0, major: 0, minor: 0, info: 0,
    },
    findings: [],
  };

  it("passes the trusted root and advertised language without sending false flags", async () => {
    const { outcome, calls, root } = await discover({
      tools: stableTools,
      languageResult: { content: [], structuredContent: { languages: ["python"] } },
      checkResult: { content: [], structuredContent: report },
    }, { request: { language: "python", changed: false, semantic: false } });
    expect(calls).toEqual([
      listCall,
      { name: "archsentinel_check", arguments: { project_root: root, language: "python" } },
    ]);
    expect(outcome).toMatchObject({ ok: true, value: { status: "PASS", language: "python" } });
  });

  it("preserves FAIL as a completed check", async () => {
    const finding = {
      ruleId: "HEX-001", severity: "CRITICAL", title: "Forbidden dependency",
      message: "Domain depends on infrastructure.", evidence: "dependency", file: "src/domain/order.ts",
    };
    const { outcome } = await discover({
      tools: stableTools,
      checkResult: {
        content: [],
        structuredContent: {
          ...report, status: "FAIL", summary: { ...report.summary, critical: 1 }, findings: [finding],
        },
      },
    }, { request });
    expect(outcome).toMatchObject({ ok: true, value: { status: "FAIL", findings: [finding] } });
  });

  it("sends only advertised opt-ins, including a Git base without requiring changed", async () => {
    const scope = {
      mode: "changed", base: "develop", comparisonCommit: "abc", changedFiles: [],
    };
    const semanticReview = { reviewedFiles: 0, confidenceThreshold: 0.8, discardedFindings: 0 };
    const { outcome, calls, root } = await discover({
      tools: expandedTools,
      checkResult: { content: [], structuredContent: { ...report, scope, semanticReview } },
    }, { request: { ...request, base: "develop", semantic: true }, allowSemantic: true });
    expect(calls).toEqual([
      listCall,
      {
        name: "archsentinel_check",
        arguments: { project_root: root, language: "typescript", base: "develop", semantic: true },
      },
    ]);
    expect(outcome).toMatchObject({ ok: true, value: { status: "PASS", scope, semanticReview } });
  });

  it("passes changed: true with no explicit base and preserves HEAD scope", async () => {
    const scope = { mode: "changed", base: "HEAD", comparisonCommit: "abc", changedFiles: [] };
    const { outcome, calls, root } = await discover({
      tools: expandedTools,
      checkResult: { content: [], structuredContent: { ...report, scope } },
    }, { request: { ...request, changed: true } });
    expect(calls).toEqual([
      listCall,
      { name: "archsentinel_check", arguments: { project_root: root, language: "typescript", changed: true } },
    ]);
    expect(outcome).toMatchObject({ ok: true, value: { status: "PASS", scope } });
  });

  it.each([
    { label: "unsupported changed", tools: stableTools, flags: { changed: true } },
    { label: "unsupported base", tools: stableTools, flags: { base: "develop" } },
    { label: "unsupported semantic", tools: stableTools, flags: { semantic: true }, allowSemantic: true },
    { label: "disabled semantic", tools: expandedTools, flags: { semantic: true } },
    { label: "blank base", tools: expandedTools, flags: { base: "  " } },
    { label: "NUL in base", tools: expandedTools, flags: { base: "dev\0elop" } },
  ])("rejects $label before invoking a tool", async ({ tools, flags, allowSemantic }) => {
    const { outcome, calls } = await discover({ tools }, {
      request: { ...request, ...flags },
      allowSemantic: allowSemantic ?? false,
    });
    expect(calls).toEqual([]);
    expect(outcome).toMatchObject({ ok: false, error: { code: "UNSUPPORTED_OPTION" } });
  });

  it("declines a language not advertised by the server", async () => {
    const { outcome, calls } = await discover({ tools: stableTools }, { request: { language: "vue" } });
    expect(calls).toEqual([listCall]);
    expect(outcome).toMatchObject({ ok: false, error: { code: "UNSUPPORTED_OPTION" } });
  });

  it("rejects a text-only language list without invoking the check", async () => {
    const { outcome, calls } = await discover({
      tools: stableTools,
      languageResult: { content: [{ type: "text", text: '{"languages":["typescript"]}' }] },
    }, { request });
    expect(calls).toEqual([listCall]);
    expect(outcome).toMatchObject({ ok: false, error: { code: "INVALID_RESPONSE" } });
  });

  it.each([
    ["a missing payload", { checkResult: { content: [] } }, "INVALID_RESPONSE"],
    ["an unknown status", {
      checkResult: { content: [], structuredContent: { ...report, status: "UNKNOWN" } },
    }, "INVALID_RESPONSE"],
    ["a managed upstream error", {
      checkResult: {
        content: [],
        isError: true,
        structuredContent: {
          status: "ERROR",
          error: { type: "analysis", code: "SOURCE_ANALYSIS_ERROR", message: "secret", path: null },
        },
      },
    }, "ARCHSENTINEL_ERROR"],
    ["a lost connection", { exitOnCheck: true }, "TRANSPORT_ERROR"],
  ] as const)("does not turn %s into a successful gate result", async (_case, scenario, code) => {
    const { outcome, calls, stoppedAfterCheck } = await discover({ tools: stableTools, ...scenario }, { request });
    expect(calls).toHaveLength(2);
    expect(outcome).toMatchObject({ ok: false, error: { code } });
    expect(JSON.stringify(outcome)).not.toContain("secret");
    expect(stoppedAfterCheck).toBe(true);
  });
});

describe("ArchSentinel MCP deadlines", () => {
  const invocation = { request: { language: "typescript" } };
  const timeoutMs = 1_500;

  it("returns a discovery timeout when the server ignores initialize", async () => {
    const { session, requests } = await discover({ stallOn: "initialize" }, undefined, timeoutMs);
    expect(session).toEqual({
      ok: false,
      error: { code: "TIMEOUT", message: "ArchSentinel discovery timed out." },
    });
    expect(requests.filter((name) => name !== "notifications/cancelled")).toEqual(["initialize"]);
  });

  it("shares one discovery budget across pages of tools/list", async () => {
    const { session, requests } = await discover({
      tools: stableTools,
      pages: true,
      pageDelayMs: 900,
    }, undefined, timeoutMs);
    expect(requests.filter((name) => name === "tools/list")).toHaveLength(2);
    expect(session).toMatchObject({ ok: false, error: { code: "TIMEOUT" } });
  });

  it("does not run the check if language discovery does not respond", async () => {
    const { session, outcome, calls } = await discover({
      tools: stableTools,
      stallOn: "archsentinel_list_languages",
    }, invocation, timeoutMs);
    expect(session.ok).toBe(true);
    expect(calls).toEqual([{ name: "archsentinel_list_languages", arguments: {} }]);
    expect(outcome).toEqual({
      ok: false,
      error: { code: "TIMEOUT", message: "Listing ArchSentinel languages timed out." },
    });
  });

  it("returns a check timeout without retrying a silent server", async () => {
    const { session, outcome, calls, root, stoppedAfterCheck } = await discover({
      tools: stableTools,
      stallOn: "archsentinel_check",
    }, invocation, timeoutMs);
    expect(session.ok).toBe(true);
    expect(calls).toEqual([
      { name: "archsentinel_list_languages", arguments: {} },
      { name: "archsentinel_check", arguments: { project_root: root, language: "typescript" } },
    ]);
    expect(outcome).toEqual({
      ok: false,
      error: { code: "TIMEOUT", message: "The ArchSentinel MCP check timed out." },
    });
    expect(stoppedAfterCheck).toBe(true);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1_800_001])(
    "rejects an invalid timeout (%s) before launching",
    async (invalidTimeoutMs) => {
      const session = await openArchitectureStdioSession({
        command: "node",
        args: [],
        root: tmpdir(),
        timeoutMs: invalidTimeoutMs,
      });
      expect(session).toMatchObject({ ok: false, error: { code: "UNSUPPORTED_OPTION" } });
    },
  );
});

describe("ArchSentinel stdio cancellation and cleanup", () => {
  const request = { language: "typescript" };

  it("does not spawn for a pre-aborted connection request", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentic-preflight-arch-aborted-"));
    try {
      const result = await openArchitectureStdioSession({
        command: process.execPath,
        args: [fixture, JSON.stringify({ tools: stableTools })],
        root,
      }, { signal: AbortSignal.abort("private cancellation reason") });

      if (result.ok) await result.value.close();
      expect(result).toEqual({
        ok: false,
        error: { code: "CANCELLED", message: "The ArchSentinel MCP operation was cancelled." },
      });
      await expect(stat(join(root, "server.pid"))).rejects.toHaveProperty("code", "ENOENT");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("aborts initialization and waits for process close", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentic-preflight-arch-cancel-open-"));
    const controller = new AbortController();
    const opening = openArchitectureStdioSession({
      command: process.execPath,
      args: [fixture, JSON.stringify({ stallOn: "initialize" })],
      root,
    }, { signal: controller.signal });
    try {
      const pid = await waitForFixtureRequest(root, '"method":"initialize"');
      controller.abort();
      expect(await opening).toMatchObject({ ok: false, error: { code: "CANCELLED" } });
      expect(serverHasStopped(pid)).toBe(true);
    } finally {
      controller.abort();
      const result = await opening;
      if (result.ok) await result.value.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["archsentinel_list_languages", false],
    ["archsentinel_check", true],
  ] as const)("cancels %s in flight and closes the session", async (operation, expectedCheck) => {
    const root = await mkdtemp(join(tmpdir(), "agentic-preflight-arch-cancel-check-"));
    const controller = new AbortController();
    try {
      const opened = await openArchitectureStdioSession({
        command: process.execPath,
        args: [fixture, JSON.stringify({ tools: stableTools, stallOn: operation })],
        root,
      });
      if (!opened.ok) throw new Error(opened.error.message);
      try {
        const pending = opened.value.check(request, { signal: controller.signal });
        const pid = await waitForFixtureRequest(root, `"name":"${operation}"`);
        controller.abort("private cancellation reason");
        expect(await pending).toEqual({
          ok: false,
          error: { code: "CANCELLED", message: "The ArchSentinel MCP operation was cancelled." },
        });
        expect(serverHasStopped(pid)).toBe(true);
        expect(await opened.value.check(request)).toMatchObject({
          ok: false,
          error: { code: "TRANSPORT_ERROR" },
        });
        const log = await readFile(join(root, "requests.log"), "utf8");
        const toolCalls = log.split("\n").filter((line) => line.includes('"method":"tools/call"'));
        expect(toolCalls.some((line) => line.includes('"name":"archsentinel_check"'))).toBe(expectedCheck);
        expect(log).not.toContain("private cancellation reason");
      } finally {
        controller.abort();
        await opened.value.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("confirms exit after forced shutdown if the server ignores graceful close", async () => {
    const { session, requests } = await discover({ tools: stableTools, resistClose: true });
    expect(session.ok).toBe(true);
    expect(requests).toContain("tools/list");
  }, 10_000);
});

describe("configured ArchSentinel session", () => {
  function nativeConfig(scenario: Scenario, allowSemantic = false) {
    return {
      version: 2,
      checks: {},
      architecture: {
        command: process.execPath,
        args: [fixture, JSON.stringify(scenario), scenario.extraArgument ?? "unused"],
        language: "python",
        allowSemantic,
      },
      security: { allowedExecutables: [process.execPath], maxTimeoutMs: 1_500 },
    };
  }

  it("binds the executable, argument vector, root and default language to the config", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentic-preflight-arch-configured-"));
    const trustedArgument = "a single argument with spaces & punctuation";
    try {
      await writeFile(join(root, CONFIG_FILE), JSON.stringify(nativeConfig({
        tools: stableTools,
        extraArgument: trustedArgument,
        languageResult: { content: [], structuredContent: { languages: ["python", "typescript"] } },
        checkResult: {
          content: [],
          structuredContent: {
            status: "PASS",
            architecture: "hexagonal",
            summary: {
              files: 0, assignedFiles: 0, unassignedFiles: 0, dependencies: 0,
              critical: 0, major: 0, minor: 0, info: 0,
            },
            findings: [],
          },
        },
      })));
      const trustedRoot = `${root}${process.platform === "win32" ? "\\" : "/"}subdir/..`;
      const opened = await openConfiguredArchitectureSession(trustedRoot, await loadVersionedConfig(root));
      if (!opened.ok) throw new Error(opened.error.message);
      try {
        expect(await opened.value.check()).toMatchObject({ ok: true, value: { language: "python" } });
        const untrustedRequest = {
          language: "typescript",
          command: "ignored-executable",
          args: ["ignored-argument"],
          project_root: "ignored-root",
          env: { ARCHSENTINEL_PYTHON: "ignored-environment" },
        };
        expect(await opened.value.check(untrustedRequest))
          .toMatchObject({ ok: true, value: { language: "typescript" } });
      } finally {
        expect(await opened.value.close()).toMatchObject({ ok: true });
      }
      expect(await readFile(join(root, "argument-probe.json"), "utf8")).toBe("true");
      const log = (await readFile(join(root, "requests.log"), "utf8")).trimEnd().split("\n")
        .map((line) => JSON.parse(line))
        .filter((entry) => entry.params?.name === "archsentinel_check");
      expect(log.map((entry) => entry.params.arguments)).toEqual([
        { project_root: resolve(root), language: "python" },
        { project_root: resolve(root), language: "typescript" },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])("restricts child environment with allowSemantic=%s", async (allowSemantic) => {
    const root = await mkdtemp(join(tmpdir(), "agentic-preflight-arch-environment-"));
    const environmentProbe = {
      ARCHSENTINEL_PYTHON: "test-python",
      ARCHSENTINEL_LLM_MODEL: "test-model",
      ARCHSENTINEL_LLM_BASE_URL: "https://example.invalid/v1",
      ARCHSENTINEL_LLM_API_KEY: "test-fake-key",
      ARCHSENTINEL_LLM_TIMEOUT_MS: "1000",
      ARCHSENTINEL_LLM_MAX_INPUT_BYTES: "2000",
      ARCHSENTINEL_LLM_OTHER: "not-allowlisted",
      AGENTIC_PREFLIGHT_TEST_PRIVATE: "not-allowlisted",
    };
    try {
      for (const [key, value] of Object.entries(environmentProbe)) vi.stubEnv(key, value);
      await writeFile(join(root, CONFIG_FILE), JSON.stringify(nativeConfig({
        tools: expandedTools,
        environmentProbe,
      }, allowSemantic)));
      const opened = await openConfiguredArchitectureSession(root, await loadVersionedConfig(root));
      if (!opened.ok) throw new Error(opened.error.message);
      expect(await opened.value.close()).toMatchObject({ ok: true });
      const observed = JSON.parse(await readFile(join(root, "environment-probe.json"), "utf8"));
      const matched = { present: true, matches: true };
      const missing = { present: false, matches: false };
      expect(observed).toEqual({
        ARCHSENTINEL_PYTHON: matched,
        ARCHSENTINEL_LLM_MODEL: allowSemantic ? matched : missing,
        ARCHSENTINEL_LLM_BASE_URL: allowSemantic ? matched : missing,
        ARCHSENTINEL_LLM_API_KEY: allowSemantic ? matched : missing,
        ARCHSENTINEL_LLM_TIMEOUT_MS: allowSemantic ? matched : missing,
        ARCHSENTINEL_LLM_MAX_INPUT_BYTES: allowSemantic ? matched : missing,
        ARCHSENTINEL_LLM_OTHER: missing,
        AGENTIC_PREFLIGHT_TEST_PRIVATE: missing,
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses the inherited project timeout instead of the SDK default", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentic-preflight-arch-config-timeout-"));
    try {
      await writeFile(join(root, CONFIG_FILE), JSON.stringify(nativeConfig({
        tools: stableTools,
        languageResult: { content: [], structuredContent: { languages: ["python"] } },
        stallOn: "archsentinel_check",
      })));
      const opened = await openConfiguredArchitectureSession(root, await loadVersionedConfig(root));
      if (!opened.ok) throw new Error(opened.error.message);
      try {
        expect(await opened.value.check()).toMatchObject({ ok: false, error: { code: "TIMEOUT" } });
      } finally {
        await opened.value.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never starts the process for a legacy config or a launch outside its allowlist", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentic-preflight-arch-config-guard-"));
    try {
      await writeFile(join(root, CONFIG_FILE), JSON.stringify({
        version: 1,
        checks: { architecture: { command: process.execPath } },
        security: { allowedExecutables: [process.execPath], maxTimeoutMs: 1_500 },
      }));
      const legacy = await openConfiguredArchitectureSession(root, await loadVersionedConfig(root));
      if (legacy.ok) await legacy.value.close();
      expect(legacy).toMatchObject({ ok: false, error: { code: "UNSUPPORTED_OPTION" } });

      await writeFile(join(root, CONFIG_FILE), JSON.stringify(nativeConfig({ tools: stableTools })));
      const config = await loadVersionedConfig(root);
      config.security.allowedExecutables = ["node"];
      const denied = await openConfiguredArchitectureSession(root, config);
      if (denied.ok) await denied.value.close();
      expect(denied).toMatchObject({ ok: false, error: { code: "UNSUPPORTED_OPTION" } });
      await expect(stat(join(root, "server.pid"))).rejects.toHaveProperty("code", "ENOENT");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
