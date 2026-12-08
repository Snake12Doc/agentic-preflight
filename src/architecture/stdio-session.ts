import { Client, DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/client";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { VERSION } from "../version.js";
import type { ArchitectureClient, ArchitectureClientResult, ArchitectureRequestOptions } from "./client-types.js";
import { ManagedStdioTransport } from "./managed-stdio-transport.js";
import { withMcpDeadline } from "./mcp-deadline.js";
import { ArchitectureMcpCancelled, classifyArchitectureMcpFailure } from "./mcp-failure.js";
import { createStdioCheckOperations } from "./stdio-check.js";
import { initializeArchitecture } from "./stdio-init.js";
import { discoverArchitectureTools, type ArchitectureCapabilities } from "./tool-discovery.js";

interface ArchitectureLaunch {
  command: string;
  args: readonly string[];
  root: string;
  allowSemantic?: boolean;
  timeoutMs?: number;
}

// Used only inside the stdio adapter, not as the SDK-independent client.
interface ArchitectureStdioSession extends Pick<ArchitectureClient, "listLanguages" | "check" | "init" | "close"> {
  capabilities: ArchitectureCapabilities;
}

type ConnectionResult = ArchitectureClientResult<ArchitectureStdioSession>;

const semanticEnvironmentKeys = [
  "ARCHSENTINEL_LLM_MODEL",
  "ARCHSENTINEL_LLM_BASE_URL",
  "ARCHSENTINEL_LLM_API_KEY",
  "ARCHSENTINEL_LLM_TIMEOUT_MS",
  "ARCHSENTINEL_LLM_MAX_INPUT_BYTES",
] as const;

function operatorEnvironment(allowSemantic: boolean): Record<string, string> {
  const keys = ["ARCHSENTINEL_PYTHON", ...(allowSemantic ? semanticEnvironmentKeys : [])];
  const env: Record<string, string> = {};
  for (const key of keys) {
    const value = process.env[key];
    if (value !== undefined && !value.startsWith("()")) env[key] = value;
  }
  return env;
}

function connectionFailure(error: unknown): ConnectionResult {
  return { ok: false, error: classifyArchitectureMcpFailure(error, "discovery") };
}

export async function openArchitectureStdioSession(
  launch: ArchitectureLaunch,
  { signal }: ArchitectureRequestOptions = {},
): Promise<ConnectionResult> {
  if (signal?.aborted) return connectionFailure(new ArchitectureMcpCancelled());
  const { command, args, root, allowSemantic = false, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MSEC } = launch;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 30 * 60 * 1_000) {
    return {
      ok: false,
      error: {
        code: "UNSUPPORTED_OPTION",
        message: "ArchSentinel MCP timeout must be an integer between 1 and 1800000 milliseconds.",
      },
    };
  }
  if (
    !isAbsolute(command) ||
    !isAbsolute(root) ||
    // The SDK uses cross-spawn, which can implicitly run Windows script shims via cmd.exe.
    (process.platform === "win32" && !/\.(exe|com)$/i.test(command))
  ) {
    return {
      ok: false,
      error: {
        code: "TRANSPORT_ERROR",
        message: "ArchSentinel requires an absolute project root and an absolute native executable.",
      },
    };
  }

  // Check for an executable file before asking cross-spawn to resolve it.
  try {
    if (!(await stat(command)).isFile()) {
      return connectionFailure(undefined);
    }
  } catch (error) {
    return connectionFailure(signal?.aborted ? new ArchitectureMcpCancelled() : error);
  }

  const transport = new ManagedStdioTransport({
    command,
    args: [...args],
    cwd: root,
    stderr: "ignore",
    // The SDK merges this explicit subset into its minimal standard environment.
    env: operatorEnvironment(allowSemantic),
  });
  const client = new Client(
    { name: "agentic-preflight", version: VERSION },
    // Both pinned ArchSentinel revisions use the initialize handshake.
    { versionNegotiation: { mode: "legacy" } },
  );
  let compatible = false;
  let closing: Promise<ArchitectureClientResult<void>> | undefined;
  const close = () => closing ??= confirmClose(transport);
  const closeOnFailure = async <T>(
    operation: () => Promise<ArchitectureClientResult<T>>,
  ): Promise<ArchitectureClientResult<T>> => {
    if (closing) {
      return { ok: false, error: { code: "TRANSPORT_ERROR", message: "The ArchSentinel MCP session is closed." } };
    }
    const result = await operation();
    if (!result.ok) await close();
    return result;
  };
  try {
    const capabilities = await withMcpDeadline(timeoutMs, async (options) => {
      await client.connect(transport, options);
      return client.getServerCapabilities()?.tools
        ? discoverArchitectureTools((await client.listTools(undefined, options)).tools)
        : undefined;
    }, signal);
    if (!capabilities) {
      return {
        ok: false,
        error: {
          code: "INCOMPATIBLE_SERVER",
          message: "ArchSentinel did not advertise the required MCP tool schemas.",
        },
      };
    }
    const operations = createStdioCheckOperations(client, root, capabilities, allowSemantic, timeoutMs);
    compatible = true;
    return {
      ok: true,
      value: {
        listLanguages: (options) => closeOnFailure(() => operations.listLanguages(options)),
        check: (request, options) => closeOnFailure(() => operations.check(request, options)),
        init: (options) => closeOnFailure(() => initializeArchitecture(client, root, timeoutMs, options)),
        capabilities,
        close,
      },
    };
  } catch (error) {
    return connectionFailure(error);
  } finally {
    if (!compatible) await close();
  }
}

async function confirmClose(transport: ManagedStdioTransport): Promise<ArchitectureClientResult<void>> {
  await transport.close();
  return transport.terminated
    ? { ok: true, value: undefined }
    : { ok: false, error: { code: "TRANSPORT_ERROR", message: "Could not confirm that the ArchSentinel process stopped." } };
}
