import type { Client } from "@modelcontextprotocol/client";
import * as z from "zod/v4";
import type {
  ArchitectureCheckRequest,
  ArchitectureClient,
  ArchitectureClientResult,
} from "./client-types.js";
import { withMcpDeadline } from "./mcp-deadline.js";
import { ArchitectureMcpCancelled, classifyArchitectureMcpFailure } from "./mcp-failure.js";
import { normalizeArchitectureCheckResult } from "./normalize-check-result.js";
import { ARCHITECTURE_TOOLS, type ArchitectureCapabilities } from "./tool-discovery.js";

const listedLanguagesSchema = z.object({
  languages: z.array(z.string().refine((value) => value.trim().length > 0)),
});

function unsupported(message: string): ArchitectureClientResult<never> {
  return { ok: false, error: { code: "UNSUPPORTED_OPTION", message } };
}

export function createStdioCheckOperations(
  client: Client,
  root: string,
  capabilities: ArchitectureCapabilities,
  allowSemantic: boolean,
  timeoutMs: number,
): Pick<ArchitectureClient, "check" | "listLanguages"> {
  const listLanguages: ArchitectureClient["listLanguages"] = async ({ signal } = {}) => {
    try {
      const response = await withMcpDeadline(timeoutMs, (options) => client.callTool({
        name: ARCHITECTURE_TOOLS.listLanguages,
        arguments: {},
      }, options), signal);
      const parsed = listedLanguagesSchema.safeParse(response.structuredContent);
      if (response.isError || !parsed.success) {
        return {
          ok: false,
          error: { code: "INVALID_RESPONSE", message: "ArchSentinel returned an invalid list of languages." },
        };
      }
      return { ok: true, value: parsed.data.languages };
    } catch (error) {
      return { ok: false, error: classifyArchitectureMcpFailure(error, "languages") };
    }
  };

  const check: ArchitectureClient["check"] = async (request: ArchitectureCheckRequest, options) => {
    const signal = options?.signal;
    if (signal?.aborted) {
      return { ok: false, error: classifyArchitectureMcpFailure(new ArchitectureMcpCancelled(), "check") };
    }
    const { language, changed, base, semantic } = request;
    if (changed === true && !capabilities.supportsChanged) {
      return unsupported("ArchSentinel does not support Git change analysis.");
    }
    if (base !== undefined) {
      if (base.trim() === "" || base.includes("\0")) {
        return unsupported("The Git base must not be blank or contain null bytes.");
      }
      if (!capabilities.supportsBase) {
        return unsupported("ArchSentinel does not support selecting a Git base.");
      }
    }
    if (semantic === true && (!allowSemantic || !capabilities.supportsSemantic)) {
      return unsupported("Semantic review is not enabled or is not supported by ArchSentinel.");
    }

    const languages = await listLanguages(options);
    if (!languages.ok) return languages;
    if (!languages.value.includes(language)) {
      return unsupported("ArchSentinel does not advertise the requested language.");
    }

    const selectedOptions = {
      ...(changed === true ? { changed: true } : {}),
      ...(base !== undefined ? { base } : {}),
      ...(semantic === true ? { semantic: true } : {}),
    };
    try {
      const response = await withMcpDeadline(timeoutMs, (options) => client.callTool({
        name: ARCHITECTURE_TOOLS.check,
        arguments: { project_root: root, language, ...selectedOptions },
      }, options), signal);
      const result = normalizeArchitectureCheckResult(response, { language, ...selectedOptions });
      return result.status === "ERROR"
        ? { ok: false, error: result.error }
        : { ok: true, value: result };
    } catch (error) {
      return { ok: false, error: classifyArchitectureMcpFailure(error, "check") };
    }
  };

  return { listLanguages, check };
}
