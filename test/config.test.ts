import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONFIG_FILE, initializeConfig, loadConfig, loadVersionedConfig, parseVersionedConfig } from "../src/config.js";

async function temporaryProject(): Promise<string> {
  return mkdtemp(join(tmpdir(), "agentic-preflight-config-"));
}

describe("configuration", () => {
  it("detects Maven projects when initializing", async () => {
    const root = await temporaryProject();
    await writeFile(join(root, "pom.xml"), "<project />");

    const path = await initializeConfig(root);
    const raw = JSON.parse(await readFile(path, "utf8")) as {
      version: number;
      checks: Record<string, { command: string }>;
    };

    expect(path).toBe(join(root, CONFIG_FILE));
    expect(raw.version).toBe(1);
    expect(raw.checks.test?.command).toBe("mvn");
    expect((await loadConfig(root)).checks.verify).toBeDefined();
  });

  it("detects pnpm and initializes checks for available scripts", async () => {
    const root = await temporaryProject();
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        packageManager: "pnpm@11.21.0",
        scripts: {
          test: "vitest run",
          lint: "eslint .",
          typecheck: "tsc --noEmit",
          build: "tsc",
          "format:check": "prettier --check .",
          dev: "vite",
        },
      }),
    );

    await initializeConfig(root);
    const config = await loadConfig(root);

    expect(config.security.allowedExecutables).toEqual(["corepack"]);
    expect(config.checks).toEqual({
      test: {
        command: "corepack",
        args: ["pnpm", "run", "test"],
        description: "Run the test suite",
      },
      lint: {
        command: "corepack",
        args: ["pnpm", "run", "lint"],
        description: "Run static analysis",
      },
      typecheck: {
        command: "corepack",
        args: ["pnpm", "run", "typecheck"],
        description: "Run type checking",
      },
      build: {
        command: "corepack",
        args: ["pnpm", "run", "build"],
        description: "Build the project",
      },
      "format-check": {
        command: "corepack",
        args: ["pnpm", "run", "format:check"],
        description: "Check formatting",
      },
    });
  });

  it("detects pnpm from its lockfile", async () => {
    const root = await temporaryProject();
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { test: "vitest" } }));
    await writeFile(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

    await initializeConfig(root);

    expect((await loadConfig(root)).checks.test).toMatchObject({
      command: "corepack",
      args: ["pnpm", "run", "test"],
    });
  });

  it("detects integration and end-to-end scripts in a pnpm workspace", async () => {
    const root = await temporaryProject();
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        packageManager: "pnpm@11.21.0",
        scripts: {
          "test:integration": "pnpm --filter api test:integration",
          "test:e2e": "pnpm --filter web test:e2e",
        },
      }),
    );
    await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");

    await initializeConfig(root);
    const config = await loadConfig(root);

    expect(config.checks).toEqual({
      integration: {
        command: "corepack",
        args: ["pnpm", "run", "test:integration"],
        description: "Run integration tests",
      },
      e2e: {
        command: "corepack",
        args: ["pnpm", "run", "test:e2e"],
        description: "Run end-to-end tests",
      },
    });
  });

  it("uses npm and only includes scripts that exist", async () => {
    const root = await temporaryProject();
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { build: "tsc" } }));

    await initializeConfig(root);
    const config = await loadConfig(root);

    expect(config.security.allowedExecutables).toEqual(["npm"]);
    expect(config.checks).toEqual({
      build: {
        command: "npm",
        args: ["run", "build"],
        description: "Build the project",
      },
    });
  });

  it("falls back to a Git check when no standard package scripts exist", async () => {
    const root = await temporaryProject();
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));

    await initializeConfig(root);
    const config = await loadConfig(root);

    expect(config.checks).toEqual({
      status: {
        command: "git",
        args: ["status", "--short"],
        description: "Confirm that Git can inspect the project",
      },
    });
  });

  it("rejects commands outside the executable allowlist", async () => {
    const root = await temporaryProject();
    await writeFile(
      join(root, CONFIG_FILE),
      JSON.stringify({
        version: 1,
        checks: {
          unsafe: { command: "sh", args: ["-c", "anything"] },
        },
        security: {
          allowedExecutables: ["node"],
          maxTimeoutMs: 1000,
        },
      }),
    );

    await expect(loadConfig(root)).rejects.toThrow("is not listed");
  });

  it("does not overwrite an existing configuration", async () => {
    const root = await temporaryProject();
    await writeFile(join(root, CONFIG_FILE), "{}\n");

    await expect(initializeConfig(root)).rejects.toThrow("already exists");
  });

  it("rejects a preflight with no checks", async () => {
    const root = await temporaryProject();
    await writeFile(
      join(root, CONFIG_FILE),
      JSON.stringify({
        version: 1,
        checks: {},
        security: {
          allowedExecutables: ["node"],
          maxTimeoutMs: 1000,
        },
      }),
    );

    await expect(loadConfig(root)).rejects.toThrow("At least one check is required");
  });
});

describe("versioned configuration", () => {
  const executable = join(tmpdir(), "not-installed", "archsentinel.exe");
  const configV2 = {
    version: 2,
    checks: {},
    architecture: { command: executable, language: "typescript" },
    security: { allowedExecutables: [executable], maxTimeoutMs: 30_000 },
  };

  it("accepts only native architecture and fills defaults without checking the executable on disk", () => {
    expect(parseVersionedConfig(configV2)).toEqual({
      ...configV2,
      architecture: { ...configV2.architecture, args: [], allowSemantic: false, timeoutMs: 30_000 },
    });
  });

  it("keeps valid commands and explicit connection options", () => {
    const architecture = {
      command: process.execPath,
      args: [join(tmpdir(), "tool with spaces", "dist", "mcp.js")],
      language: "python",
      allowSemantic: true,
      timeoutMs: 1_500,
    };
    const result = parseVersionedConfig({
      ...configV2,
      checks: { typecheck: { command: "npm" } },
      security: { ...configV2.security, allowedExecutables: ["npm", process.execPath] },
      architecture,
    });
    expect(result).toMatchObject({
      version: 2,
      checks: { typecheck: { command: "npm", args: [] } },
      architecture,
    });
  });

  it("keeps checks.architecture valid as a legacy command only in version 1", () => {
    const legacy = {
      version: 1,
      checks: { architecture: { command: "node", args: ["check.mjs"] } },
      security: { allowedExecutables: ["node"], maxTimeoutMs: 10_000 },
    };
    expect(parseVersionedConfig(legacy)).toEqual(legacy);
    expect(() => parseVersionedConfig({ ...legacy, architecture: configV2.architecture }))
      .toThrow("Unrecognized key: \"architecture\"");
    expect(() => parseVersionedConfig({ ...configV2, checks: legacy.checks }))
      .toThrow(/checks\.architecture.*remove the legacy check or restore version 1/);
  });

  it.each([
    ["absent", {}],
    ["unknown", { version: 3 }],
    ["string", { version: "2" }],
  ])("rejects an %s version instead of trying another schema", (_name, versioned) => {
    expect(() => parseVersionedConfig(versioned)).toThrow("unsupported configuration version");
  });

  it("requires the connection block and checks record in v2", () => {
    const base = { version: 2, checks: {}, security: configV2.security };
    expect(() => parseVersionedConfig(base)).toThrow(/architecture/);
    expect(() => parseVersionedConfig({ ...base, architecture: null })).toThrow(/architecture/);
    const { checks: _checks, ...withoutChecks } = configV2;
    expect(() => parseVersionedConfig(withoutChecks)).toThrow(/checks/);
  });

  it.each([
    ["bare command", { command: "node" }, /absolute executable/],
    ["relative command", { command: "./archsentinel.exe" }, /absolute executable/],
    ["NUL in executable", { command: `${executable}\0` }, /null bytes/],
    ["non-string argument", { args: [123] }, /architecture\.args/],
    ["NUL in argument", { args: ["argument\0"] }, /null bytes/],
    ["blank language", { language: " " }, /architecture\.language/],
    ["non-boolean semantic flag", { allowSemantic: "yes" }, /architecture\.allowSemantic/],
    ["non-positive timeout", { timeoutMs: 0 }, /architecture\.timeoutMs/],
    ["timeout above max", { timeoutMs: 30_001 }, /Architecture timeout exceeds/],
    ["extra environment", { env: { ARCHSENTINEL_LLM_API_KEY: "not-a-real-secret" } }, /Unrecognized key: "env"/],
    ["alternate root", { root: tmpdir() }, /Unrecognized key: "root"/],
  ] as const)("rejects %s", (_name, fields, error) => {
    expect(() => parseVersionedConfig({ ...configV2, architecture: { ...configV2.architecture, ...fields } }))
      .toThrow(error);
  });

  it.skipIf(process.platform !== "win32")("rejects Windows command shims", () => {
    const command = join(tmpdir(), "archsentinel.cmd");
    expect(() => parseVersionedConfig({
      ...configV2,
      architecture: { ...configV2.architecture, command },
      security: { ...configV2.security, allowedExecutables: [command] },
    })).toThrow("Must be a native Windows executable");
  });

  it("enforces the allowlist and time limits for the native executable and ordinary checks", () => {
    expect(() => parseVersionedConfig({
      ...configV2,
      security: { ...configV2.security, allowedExecutables: ["npm"] },
    })).toThrow("Architecture executable is not listed");
    expect(() => parseVersionedConfig({
      ...configV2,
      checks: { test: { command: "npm" } },
    })).toThrow("Check 'test' uses 'npm', which is not listed");
    expect(() => parseVersionedConfig({
      ...configV2,
      checks: { test: { command: "npm", timeoutMs: 30_001 } },
      security: { ...configV2.security, allowedExecutables: [executable, "npm"] },
    })).toThrow("Check 'test' exceeds security.maxTimeoutMs");
  });

  it("never lets the public v1 loader ignore a valid native configuration", async () => {
    const root = await temporaryProject();
    try {
      const path = join(root, CONFIG_FILE);
      const raw = JSON.stringify(configV2);
      await writeFile(path, raw);

      expect(await loadVersionedConfig(root)).toEqual(parseVersionedConfig(configV2));
      await expect(loadConfig(root)).rejects.toThrow(/Invalid agentic-preflight\.json:.*version/);
      await expect(initializeConfig(root)).rejects.toThrow("already exists");
      expect(await readFile(path, "utf8")).toBe(raw);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects an unsafe version 2 file at the internal loader boundary", async () => {
    const root = await temporaryProject();
    try {
      await writeFile(join(root, CONFIG_FILE), JSON.stringify({
        ...configV2,
        security: { ...configV2.security, allowedExecutables: ["npm"] },
      }));
      await expect(loadVersionedConfig(root)).rejects.toThrow("Architecture executable is not listed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
