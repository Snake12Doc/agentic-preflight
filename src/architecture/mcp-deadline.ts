import { SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { ArchitectureMcpCancelled } from "./mcp-failure.js";

interface DeadlineOptions {
  signal: AbortSignal;
  timeout: number;
}

export async function withMcpDeadline<T>(
  timeoutMs: number,
  operation: (options: DeadlineOptions) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw new ArchitectureMcpCancelled();

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    // The SDK's timeout is per request/page. Also bound the whole operation.
    const interruption = new Promise<never>((_, reject) => {
      const interrupt = (error: Error) => {
        reject(error);
        controller.abort(error);
      };
      onAbort = () => interrupt(new ArchitectureMcpCancelled());
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(
        () => interrupt(new SdkError(SdkErrorCode.RequestTimeout, "ArchSentinel MCP deadline expired.")),
        timeoutMs,
      );
    });
    return await Promise.race([
      interruption,
      operation({ signal: controller.signal, timeout: timeoutMs }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}
