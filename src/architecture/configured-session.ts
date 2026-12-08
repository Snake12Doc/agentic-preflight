import { resolve } from "node:path";
import type { VersionedPreflightConfig } from "../types.js";
import type {
  ArchitectureCheckRequest,
  ArchitectureClient,
  ArchitectureClientResult,
  ArchitectureRequestOptions,
} from "./client-types.js";
import { openArchitectureStdioSession } from "./stdio-session.js";

type ConfiguredCheckRequest = Omit<ArchitectureCheckRequest, "language"> & { language?: string };

interface ConfiguredArchitectureSession extends Pick<ArchitectureClient, "listLanguages" | "init" | "close"> {
  check(
    request?: ConfiguredCheckRequest,
    options?: ArchitectureRequestOptions,
  ): ReturnType<ArchitectureClient["check"]>;
}

export async function runAndCloseArchitecture<T>(
  session: Pick<ArchitectureClient, "close">,
  operation: () => Promise<ArchitectureClientResult<T>>,
): Promise<ArchitectureClientResult<T>> {
  let result;
  let closed;
  try {
    result = await operation();
  } finally {
    closed = await session.close();
  }
  return result.ok && !closed.ok ? closed : result;
}

/**
 * Bind the internal MCP session to the operator's project and validated configuration.
 * Tool requests can select analysis options, never executable, arguments, root or environment.
 */
export async function openConfiguredArchitectureSession(
  root: string,
  config: VersionedPreflightConfig,
  options?: ArchitectureRequestOptions,
): Promise<ArchitectureClientResult<ConfiguredArchitectureSession>> {
  if (config.version !== 2) {
    return {
      ok: false,
      error: { code: "UNSUPPORTED_OPTION", message: "Native architecture is not configured for this project." },
    };
  }
  const { command, args, language, timeoutMs, allowSemantic } = config.architecture;
  if (!config.security.allowedExecutables.includes(command) || timeoutMs > config.security.maxTimeoutMs) {
    return {
      ok: false,
      error: { code: "UNSUPPORTED_OPTION", message: "The architecture launch violates the project security policy." },
    };
  }

  const opened = await openArchitectureStdioSession({
    command,
    args,
    root: resolve(root),
    timeoutMs,
    allowSemantic,
  }, options);
  if (!opened.ok) return opened;

  const session = opened.value;
  return {
    ok: true,
    value: {
      listLanguages: session.listLanguages,
      check: ({ language: selectedLanguage = language, changed, base, semantic } = {}, requestOptions) => session.check(
        {
          language: selectedLanguage,
          ...(changed === true ? { changed: true } : {}),
          ...(base === undefined ? {} : { base }),
          ...(semantic === true ? { semantic: true } : {}),
        },
        requestOptions,
      ),
      init: session.init,
      close: session.close,
    },
  };
}
