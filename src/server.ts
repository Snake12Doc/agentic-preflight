import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import type { ArchitectureClientError } from "./architecture/client-types.js";
import { openConfiguredArchitectureSession, runAndCloseArchitecture } from "./architecture/configured-session.js";
import type { ArchitectureCheckResult } from "./architecture/result-types.js";
import { ARCHITECTURE_TOOLS } from "./architecture/tool-discovery.js";
import { loadVersionedConfig } from "./config.js";
import { ARCHITECTURE_CHECK, loadLatestVersionedReport, runVersionedChecks, saveReport } from "./runner.js";
import type { VersionedPreflightReport } from "./types.js";
import { VERSION } from "./version.js";

function toolError(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

function errorResult(error: unknown) {
  return toolError(error instanceof Error ? error.message : "Unexpected error");
}

function architectureCheckResponse(result: ArchitectureCheckResult) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
    structuredContent: result,
    isError: result.status === "ERROR",
  };
}

function architectureCheckError(language: string | undefined, error: ArchitectureClientError) {
  if (language === undefined || error.code === "CANCELLED") return toolError(error.message);
  return architectureCheckResponse({ status: "ERROR", language, error });
}

function reportResponse(report: VersionedPreflightReport) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(report, null, 2) }],
    structuredContent: { report },
  };
}

export function createMcpServer(root: string): McpServer {
  const server = new McpServer({
    name: "agentic-preflight",
    version: VERSION,
  });

  async function runAndSaveReport(checks: string[] | undefined, signal: AbortSignal) {
    try {
      const config = await loadVersionedConfig(root);
      const report = await runVersionedChecks(root, config, checks, { signal });
      await saveReport(root, report, { signal });
      return { ...reportResponse(report), isError: !report.passed };
    } catch (error) {
      return errorResult(error);
    }
  }

  server.registerTool(
    "list_checks",
    {
      title: "List configured quality checks",
      description: "List the checks that agents are allowed to run for this project.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      try {
        const config = await loadVersionedConfig(root);
        const commands = Object.entries(config.checks).map(([name, check]) => ({
          name,
          description: check.description ?? "",
          command: check.command,
          args: check.args,
        }));
        const checks = config.version === 2 ? [...commands, {
          name: ARCHITECTURE_CHECK,
          description: "Run a full static architecture check with ArchSentinel.",
          kind: "architecture",
        }] : commands;
        return {
          content: [{ type: "text", text: JSON.stringify(checks, null, 2) }],
          structuredContent: { checks },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "run_check",
    {
      title: "Run one quality check",
      description: "Run one named, allowlisted project check and persist its report.",
      inputSchema: z.object({
        name: z.string().trim().min(1).max(100),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    ({ name }, { mcpReq: { signal } }) => runAndSaveReport([name], signal),
  );

  server.registerTool(
    "run_preflight",
    {
      title: "Run the project preflight",
      description: "Run all configured checks, or a selected subset, and persist the report.",
      inputSchema: z.object({
        checks: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    ({ checks }, { mcpReq: { signal } }) => runAndSaveReport(checks, signal),
  );

  server.registerTool(
    "latest_report",
    {
      title: "Read the latest preflight report",
      description: "Return the most recently persisted project quality report.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      try {
        return reportResponse(await loadLatestVersionedReport(root));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    ARCHITECTURE_TOOLS.listLanguages,
    {
      title: "List ArchSentinel languages",
      description: "List the source languages supported by the configured ArchSentinel server.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (_args, { mcpReq: { signal } }) => {
      try {
        const config = await loadVersionedConfig(root);
        const opened = await openConfiguredArchitectureSession(root, config, { signal });
        if (!opened.ok) return toolError(opened.error.message);

        const session = opened.value;
        const result = await runAndCloseArchitecture(session, () => session.listLanguages({ signal }));
        if (!result.ok) return toolError(result.error.message);

        const value = { languages: result.value };
        return {
          content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
          structuredContent: value,
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    ARCHITECTURE_TOOLS.check,
    {
      title: "Check project architecture",
      description: "Analyze the configured project with ArchSentinel without saving a preflight report. Semantic review can send source code to the configured provider.",
      inputSchema: z.strictObject({
        language: z.string().min(1).exactOptional().describe("Advertised language; defaults to the project configuration"),
        changed: z.boolean().exactOptional().describe("Analyze Git working-tree changes when supported"),
        base: z.string().min(1).exactOptional().describe("Git base reference; implies change analysis"),
        semantic: z.boolean().exactOptional().describe("Request semantic review when supported and enabled by the operator"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (args, { mcpReq: { signal } }) => {
      try {
        const config = await loadVersionedConfig(root);
        const language = config.version === 2 ? args.language ?? config.architecture.language : undefined;
        const opened = await openConfiguredArchitectureSession(root, config, { signal });
        if (!opened.ok) return architectureCheckError(language, opened.error);

        const session = opened.value;
        const result = await runAndCloseArchitecture(session, () => session.check(args, { signal }));
        if (!result.ok) return architectureCheckError(language, result.error);
        return architectureCheckResponse(result.value);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    ARCHITECTURE_TOOLS.init,
    {
      title: "Initialize project architecture",
      description: "Create architecture.yaml with ArchSentinel defaults without overwriting an existing file.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (_args, { mcpReq: { signal } }) => {
      try {
        const config = await loadVersionedConfig(root);
        const opened = await openConfiguredArchitectureSession(root, config, { signal });
        if (!opened.ok) return toolError(opened.error.message);

        const session = opened.value;
        const result = await runAndCloseArchitecture(session, () => session.init({ signal }));
        if (!result.ok) return toolError(result.error.message);

        const value = { result: result.value };
        return {
          content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
          structuredContent: value,
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  return server;
}

export function startMcpServer(root: string) {
  const handle = serveStdio(() => createMcpServer(root));
  const shutdown = () => {
    void handle.close();
  };
  // The SDK's stdio server does not close its session when the client ends stdin.
  // Closing the session aborts pending requests so they can close their children.
  process.stdin.once("end", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return {
    async close() {
      process.stdin.off("end", shutdown);
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      await handle.close();
    },
  };
}
