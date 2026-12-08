import { access, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, join } from "node:path";
import * as z from "zod/v4";
import type { PreflightConfig, VersionedPreflightConfig } from "./types.js";

export const CONFIG_FILE = "agentic-preflight.json";

const checkDefinitionSchema = z
  .object({
    command: z.string().trim().min(1),
    args: z.array(z.string()).default([]),
    description: z.string().trim().min(1).exactOptional(),
    timeoutMs: z.int().positive().exactOptional(),
  })
  .strict();

const checksSchema = z.record(z.string().regex(/^[a-z0-9][a-z0-9-]*$/), checkDefinitionSchema);
const securitySchema = z.strictObject({
  allowedExecutables: z.array(z.string().trim().min(1)).min(1),
  maxTimeoutMs: z.int().positive().max(30 * 60 * 1_000),
});

const configV1Schema = z.strictObject({
  version: z.literal(1),
  checks: checksSchema.refine((checks) => Object.keys(checks).length > 0, "At least one check is required"),
  security: securitySchema,
});

const withoutNullBytes = z.string().refine((value) => !value.includes("\0"), "Must not contain null bytes");
const architectureConnectionSchema = z.strictObject({
  command: z.string().trim().min(1)
    .pipe(withoutNullBytes)
    .refine(isAbsolute, "Must be an absolute executable path")
    .refine(
      (command) => process.platform !== "win32" || /\.(exe|com)$/i.test(command),
      "Must be a native Windows executable (.exe or .com)",
    ),
  args: z.array(withoutNullBytes).default([]),
  language: z.string().trim().min(1),
  timeoutMs: z.int().positive().exactOptional(),
  allowSemantic: z.boolean().default(false),
});

const configV2Schema = z.strictObject({
  version: z.literal(2),
  checks: checksSchema,
  security: securitySchema,
  architecture: architectureConnectionSchema,
});

function parseSchema<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid ${CONFIG_FILE}: ${details}`);
  }
  return result.data;
}

function validateCommandChecks({ checks, security }: Pick<PreflightConfig, "checks" | "security">): void {
  for (const [name, check] of Object.entries(checks)) {
    if (!security.allowedExecutables.includes(check.command)) {
      throw new Error(
        `Check '${name}' uses '${check.command}', which is not listed in security.allowedExecutables`,
      );
    }
    if (check.timeoutMs && check.timeoutMs > security.maxTimeoutMs) {
      throw new Error(`Check '${name}' exceeds security.maxTimeoutMs`);
    }
  }
}

function parseConfigV1(value: unknown): PreflightConfig {
  const config = parseSchema(configV1Schema, value);
  validateCommandChecks(config);
  return config;
}

// The CLI and MCP use this parser; the legacy library loader remains v1.
export function parseVersionedConfig(value: unknown): VersionedPreflightConfig {
  const version = typeof value === "object" && value !== null && "version" in value
    ? value.version
    : undefined;
  if (version === 1) return parseConfigV1(value);
  if (version !== 2) {
    throw new Error(`Invalid ${CONFIG_FILE}: unsupported configuration version (expected 1 or 2)`);
  }

  const config = parseSchema(configV2Schema, value);
  if (Object.hasOwn(config.checks, "architecture")) {
    throw new Error(
      "Native architecture conflicts with 'checks.architecture'; remove the legacy check or restore version 1 without the native block.",
    );
  }
  validateCommandChecks(config);
  if (!config.security.allowedExecutables.includes(config.architecture.command)) {
    throw new Error("Architecture executable is not listed in security.allowedExecutables");
  }
  const timeoutMs = config.architecture.timeoutMs ?? config.security.maxTimeoutMs;
  if (timeoutMs > config.security.maxTimeoutMs) {
    throw new Error("Architecture timeout exceeds security.maxTimeoutMs");
  }
  return { ...config, architecture: { ...config.architecture, timeoutMs } };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

const nodeChecks = [
  ["test", "test", "Run the test suite"],
  ["lint", "lint", "Run static analysis"],
  ["typecheck", "typecheck", "Run type checking"],
  ["build", "build", "Build the project"],
  ["format-check", "format:check", "Check formatting"],
  ["integration", "test:integration", "Run integration tests"],
  ["e2e", "test:e2e", "Run end-to-end tests"],
] as const;

async function createNodeConfig(root: string): Promise<PreflightConfig | undefined> {
  const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
    packageManager?: unknown;
    scripts?: unknown;
  };
  const scripts =
    packageJson.scripts && typeof packageJson.scripts === "object"
      ? (packageJson.scripts as Record<string, unknown>)
      : {};

  let packageManager =
    typeof packageJson.packageManager === "string"
      ? packageJson.packageManager.split("@", 1)[0]
      : undefined;
  if (!packageManager || !["npm", "pnpm", "yarn"].includes(packageManager)) {
    packageManager = (await exists(join(root, "pnpm-lock.yaml")))
      ? "pnpm"
      : (await exists(join(root, "yarn.lock")))
        ? "yarn"
        : "npm";
  }

  const command = packageManager === "npm" ? "npm" : "corepack";
  const managerArgs = packageManager === "npm" ? [] : [packageManager];
  const checks = Object.fromEntries(
    nodeChecks
      .filter(([, script]) => typeof scripts[script] === "string")
      .map(([name, script, description]) => [
        name,
        {
          command,
          args: [...managerArgs, "run", script],
          description,
        },
      ]),
  );

  if (Object.keys(checks).length === 0) return undefined;

  return {
    version: 1,
    checks,
    security: {
      allowedExecutables: [command],
      maxTimeoutMs: 300_000,
    },
  };
}

export async function createDefaultConfig(root: string): Promise<PreflightConfig> {
  if (await exists(join(root, "pom.xml"))) {
    const wrapper = (await exists(join(root, "mvnw"))) ? "./mvnw" : "mvn";
    return {
      version: 1,
      checks: {
        test: {
          command: wrapper,
          args: ["test"],
          description: "Run the Maven test suite",
        },
        verify: {
          command: wrapper,
          args: ["verify", "-DskipTests"],
          description: "Run the Maven verification lifecycle",
        },
      },
      security: {
        allowedExecutables: [wrapper],
        maxTimeoutMs: 300_000,
      },
    };
  }

  if (await exists(join(root, "package.json"))) {
    const nodeConfig = await createNodeConfig(root);
    if (nodeConfig) return nodeConfig;
  }

  return {
    version: 1,
    checks: {
      status: {
        command: "git",
        args: ["status", "--short"],
        description: "Confirm that Git can inspect the project",
      },
    },
    security: {
      allowedExecutables: ["git"],
      maxTimeoutMs: 60_000,
    },
  };
}

export async function initializeConfig(root: string): Promise<string> {
  const path = join(root, CONFIG_FILE);
  if (await exists(path)) {
    throw new Error(`${CONFIG_FILE} already exists`);
  }

  const config = await createDefaultConfig(root);
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx" });
  return path;
}

async function readConfig(root: string): Promise<unknown> {
  const path = join(root, CONFIG_FILE);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error(`${CONFIG_FILE} was not found in ${root}. Run 'agentic-preflight init' first.`);
    }
    throw error;
  }

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`${CONFIG_FILE} contains invalid JSON`);
  }
}

export async function loadConfig(root: string): Promise<PreflightConfig> {
  return parseConfigV1(await readConfig(root));
}

/** Internal loader for consumers that honor the native architecture configuration. */
export async function loadVersionedConfig(root: string): Promise<VersionedPreflightConfig> {
  return parseVersionedConfig(await readConfig(root));
}
