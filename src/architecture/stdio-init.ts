import type { Client } from "@modelcontextprotocol/client";
import * as z from "zod/v4";
import type { ArchitectureClient, ArchitectureRequestOptions } from "./client-types.js";
import { withMcpDeadline } from "./mcp-deadline.js";
import { classifyArchitectureMcpFailure } from "./mcp-failure.js";
import { ARCHITECTURE_TOOLS } from "./tool-discovery.js";

const initResultSchema = z.object({ result: z.enum(["created", "already-exists"]) });

export async function initializeArchitecture(
  client: Client,
  root: string,
  timeoutMs: number,
  { signal }: ArchitectureRequestOptions = {},
): ReturnType<ArchitectureClient["init"]> {
  try {
    // ArchSentinel owns the atomic, exclusive create; do not check for existence here.
    const response = await withMcpDeadline(timeoutMs, (options) => client.callTool({
      name: ARCHITECTURE_TOOLS.init,
      arguments: { project_root: root },
    }, options), signal);
    if (response.isError) {
      return {
        ok: false,
        error: { code: "ARCHSENTINEL_ERROR", message: "ArchSentinel could not initialize architecture.yaml." },
      };
    }
    const parsed = initResultSchema.safeParse(response.structuredContent);
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: "INVALID_RESPONSE", message: "ArchSentinel returned an invalid MCP init result." },
      };
    }
    return { ok: true, value: parsed.data.result };
  } catch (error) {
    return { ok: false, error: classifyArchitectureMcpFailure(error, "init") };
  }
}
