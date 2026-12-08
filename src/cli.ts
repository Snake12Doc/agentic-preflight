#!/usr/bin/env node

import { resolve } from "node:path";
import type { ArchitectureReportResult } from "./architecture/result-types.js";
import { initializeConfig, loadVersionedConfig } from "./config.js";
import { loadLatestVersionedReport, runVersionedChecks, saveReport } from "./runner.js";
import { startMcpServer } from "./server.js";
import type { VersionedPreflightReport } from "./types.js";
import { VERSION } from "./version.js";
const root = resolve(process.env.AGENTIC_PREFLIGHT_ROOT ?? process.cwd());

const HELP = `agentic-preflight ${VERSION}

Local quality gates for AI coding agents.

Usage:
  agentic-preflight init
  agentic-preflight check [check...]
  agentic-preflight test
  agentic-preflight report
  agentic-preflight mcp

Environment:
  AGENTIC_PREFLIGHT_ROOT  Project directory used by the CLI and MCP server
`;

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) {
    return `${durationMs}ms`;
  }
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function printArchitecture(architecture: ArchitectureReportResult): void {
  if (architecture.status === "NOT_SELECTED") {
    process.stdout.write("NOT_SELECTED architecture\n");
    return;
  }
  const marker = architecture.status.padEnd(9);
  if (architecture.status === "ERROR") {
    const { code, upstreamCode, message } = architecture.error;
    const diagnostic = upstreamCode ? `${code}/${upstreamCode}` : code;
    process.stdout.write(`${marker} architecture (${architecture.language})\n${diagnostic}: ${message}\n`);
    return;
  }
  process.stdout.write(`${marker} architecture (${architecture.language}, ${architecture.style})\n`);
  for (const finding of architecture.findings) {
    const location = finding.line === undefined ? finding.file : `${finding.file}:${finding.line}`;
    process.stdout.write(`${finding.severity} ${finding.ruleId} ${location}: ${finding.message}\n`);
  }
}

function printReport(report: VersionedPreflightReport): void {
  for (const result of report.results) {
    const marker = result.status === "passed" ? "PASS" : result.status.toUpperCase();
    process.stdout.write(`${marker.padEnd(9)} ${result.name} (${formatDuration(result.durationMs)})\n`);
    if (result.status !== "passed") {
      const output = result.stderr || result.stdout;
      if (output) {
        process.stdout.write(`${output}\n`);
      }
    }
  }
  if (report.version === 2) printArchitecture(report.architecture);
  process.stdout.write(`\nPreflight ${report.passed ? "passed" : "failed"}.\n`);
}

async function main(): Promise<void> {
  const [command = "help", ...args] = process.argv.slice(2);

  switch (command) {
    case "init": {
      const path = await initializeConfig(root);
      process.stdout.write(`Created ${path}\n`);
      break;
    }
    case "check":
    case "test": {
      const config = await loadVersionedConfig(root);
      if (command === "test" && !Object.hasOwn(config.checks, "test")) {
        throw new Error("No check named 'test' is configured");
      }
      const report = await runVersionedChecks(root, config, command === "test" ? ["test"] : args);
      await saveReport(root, report);
      printReport(report);
      if (!report.passed) {
        process.exitCode = 1;
      }
      break;
    }
    case "report": {
      printReport(await loadLatestVersionedReport(root));
      break;
    }
    case "mcp": {
      startMcpServer(root);
      break;
    }
    case "--version":
    case "-v":
      process.stdout.write(`${VERSION}\n`);
      break;
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(HELP);
      break;
    default:
      throw new Error(`Unknown command '${command}'. Run 'agentic-preflight --help'.`);
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unexpected error";
  process.stderr.write(`agentic-preflight: ${message}\n`);
  process.exitCode = 1;
});
