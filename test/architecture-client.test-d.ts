import { expectTypeOf } from "vitest";
import type {
  ArchitectureClient,
  ArchitectureClientResult,
} from "../src/architecture/client-types.js";
import type { ArchitectureCheckResult } from "../src/architecture/result-types.js";

const client: ArchitectureClient = {
  connect: async () => ({ ok: true, value: undefined }),
  listLanguages: async () => ({ ok: true, value: ["typescript"] }),
  check: async ({ language }, options) => {
    if (options?.signal?.aborted) {
      return { ok: false, error: { code: "CANCELLED", message: "Cancelled." } };
    }
    return {
      ok: true,
      value: {
        status: "FAIL",
        language,
        style: "hexagonal",
        summary: {
          files: 2,
          assignedFiles: 2,
          unassignedFiles: 0,
          dependencies: 1,
          critical: 1,
          major: 0,
          minor: 0,
          info: 0,
        },
        findings: [
          {
            ruleId: "HEX-001",
            severity: "CRITICAL",
            title: "Forbidden layer dependency",
            message: "Domain depends on infrastructure.",
            file: "src/domain/order.ts",
            evidence: "src/domain/order.ts -> src/infrastructure/storage.ts",
          },
        ],
      },
    };
  },
  init: async () => ({ ok: true, value: "already-exists" }),
  close: async () => ({ ok: true, value: undefined }),
};

async function inspectArchitecture(client: ArchitectureClient, signal: AbortSignal) {
  try {
    const connected = await client.connect({ signal });
    if (!connected.ok) return connected.error.code;

    const languages = await client.listLanguages({ signal });
    if (!languages.ok) return languages.error.code;
    const language = languages.value[0];
    if (language === undefined) return;

    const result = await client.check({ language }, { signal });
    if (result.ok) {
      expectTypeOf(result.value.status).toEqualTypeOf<"PASS" | "FAIL">();
      expectTypeOf(result.value).toExtend<ArchitectureCheckResult>();
      return result.value.status;
    }

    if (result.error.code === "CANCELLED") return;
    expectTypeOf(result.error).toEqualTypeOf<
      Extract<ArchitectureCheckResult, { status: "ERROR" }>["error"]
    >();
    return result.error.code;
  } finally {
    await client.close();
  }
}

expectTypeOf(inspectArchitecture).parameter(0).toEqualTypeOf<ArchitectureClient>();
expectTypeOf(client.init()).toEqualTypeOf<
  Promise<ArchitectureClientResult<"created" | "already-exists">>
>();
expectTypeOf(client.close()).toEqualTypeOf<Promise<ArchitectureClientResult<void>>>();

// @ts-expect-error The trusted project root is fixed by the adapter, not by the caller.
client.check({ language: "typescript", projectRoot: "/another/project" });
// @ts-expect-error Consumers cannot invoke arbitrary MCP tools.
client.callTool({ name: "another_tool" });
