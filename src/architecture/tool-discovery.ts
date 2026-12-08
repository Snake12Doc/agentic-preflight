import * as z from "zod/v4";

export const ARCHITECTURE_TOOLS = {
  listLanguages: "archsentinel_list_languages",
  check: "archsentinel_check",
  init: "archsentinel_init",
} as const;

export interface ArchitectureCapabilities {
  supportsChanged: boolean;
  supportsBase: boolean;
  supportsSemantic: boolean;
}

const annotations = {
  description: z.string().optional(),
  title: z.string().optional(),
  default: z.unknown().optional(),
  examples: z.array(z.unknown()).optional(),
};

// Recognize the flat schemas advertised by the supported ArchSentinel builds.
// Reject unknown constraints rather than guessing whether they allow a call.
const objectSchema = z.strictObject({
  ...annotations,
  $schema: z.string().optional(),
  type: z.literal("object"),
  properties: z.record(z.string(), z.unknown()).optional(),
  required: z.array(z.string()).optional(),
  additionalProperties: z.boolean().optional(),
});
const stringSchema = z.strictObject({
  ...annotations,
  type: z.literal("string"),
  minLength: z.int().min(0).max(1).optional(),
});
const booleanSchema = z.strictObject({ ...annotations, type: z.literal("boolean") });

interface AdvertisedTool {
  name: string;
  inputSchema: unknown;
}

function readProperties(
  tools: readonly AdvertisedTool[],
  name: string,
  baseArguments: readonly string[],
): Record<string, unknown> | undefined {
  const matches = tools.filter((tool) => tool.name === name);
  const [match] = matches;
  if (matches.length !== 1 || !match) return;

  const schema = objectSchema.safeParse(match.inputSchema);
  if (!schema.success) return;
  if (schema.data.required?.some((key) => !baseArguments.includes(key))) return;

  const properties = schema.data.properties ?? {};
  if (baseArguments.some((key) => !stringSchema.safeParse(properties[key]).success)) return;
  return properties;
}

export function discoverArchitectureTools(
  tools: readonly AdvertisedTool[],
): ArchitectureCapabilities | undefined {
  const languages = readProperties(tools, ARCHITECTURE_TOOLS.listLanguages, []);
  const check = readProperties(tools, ARCHITECTURE_TOOLS.check, ["project_root", "language"]);
  const init = readProperties(tools, ARCHITECTURE_TOOLS.init, ["project_root"]);
  if (!languages || !check || !init) return;

  return {
    supportsChanged: booleanSchema.safeParse(check.changed).success,
    supportsBase: stringSchema.safeParse(check.base).success,
    supportsSemantic: booleanSchema.safeParse(check.semantic).success,
  };
}
