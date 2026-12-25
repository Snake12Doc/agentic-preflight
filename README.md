# agentic-preflight

**English** | [Español](README.es.md)

Local quality gates for AI coding agents, exposed through both a CLI and an
MCP server.

`agentic-preflight` lets a project owner define the exact tests, builds, static
analysis, and formatting checks an agent may run. Agents select checks by name;
they never submit arbitrary shell commands.

## Why

AI-assisted development is faster when feedback arrives before a pull request,
but speed should not require bypassing deterministic quality controls. This
project makes existing project checks discoverable and executable by agents
while keeping command selection under repository control.

## Features

- CLI for initializing, running, and reporting project checks.
- MCP tools for running checks, reading reports, and working with ArchSentinel.
- Executable allowlist, bounded timeouts, no shell interpolation.
- Persistent JSON reports for agent and human review.
- Automatic starter configuration for Maven, npm, pnpm, and Yarn projects.
- Reusable skills for test generation, code review, and PR preflight.
- Complete Spring Boot example.

## Requirements

- Node.js 20 or later.
- The build tools required by the configured project checks.

## Quick start

```bash
npm install --save-dev agentic-preflight
npx agentic-preflight init
npx agentic-preflight check
```

Until the package is published, clone the repository and use the local build:

```bash
npm install
npm run build
node dist/cli.js --help
```

## Configuration

`agentic-preflight init` creates `agentic-preflight.json` in the current
project. A Maven configuration can look like this:

For Node.js projects, initialization detects test, lint, typecheck, build,
format checking, integration, and end-to-end package scripts when present.

```json
{
  "version": 1,
  "checks": {
    "test": {
      "command": "./mvnw",
      "args": ["test"],
      "description": "Run unit and integration tests",
      "timeoutMs": 300000
    },
    "quality": {
      "command": "./mvnw",
      "args": ["verify", "-Pquality"],
      "description": "Run static analysis and quality rules"
    }
  },
  "security": {
    "allowedExecutables": ["./mvnw"],
    "maxTimeoutMs": 300000
  }
}
```

Commands are executed directly, without a shell. Features such as pipes,
redirects, command substitution, and `sh -c` are intentionally unsupported.
Checks receive `CI=true` by default to prevent interactive prompts; an existing
`CI` environment value is preserved.

## CLI

```text
agentic-preflight init               Create a starter configuration
agentic-preflight check              Run every configured check
agentic-preflight check test quality Run selected checks in order
agentic-preflight test               Run the check named "test"
agentic-preflight report             Print the latest saved report
agentic-preflight mcp                Start the stdio MCP server
```

Set `AGENTIC_PREFLIGHT_ROOT` when the MCP client starts the server from a
different directory.

## MCP server

Configure only Preflight in the MCP client. For a checkout of this revision,
run `npm ci` and point the client at the built CLI:

```json
{
  "mcpServers": {
    "agentic-preflight": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/agentic-preflight/dist/cli.js", "mcp"],
      "env": {
        "AGENTIC_PREFLIGHT_ROOT": "/absolute/path/to/project"
      }
    }
  }
}
```

Preflight starts ArchSentinel from the project's configuration below. The
client does not need a separate ArchSentinel entry.

### Tools

| Tool | Purpose |
| --- | --- |
| `list_checks` | List the checks an agent is allowed to run. |
| `run_check` | Run one named check and save its report. |
| `run_preflight` | Run every check or a selected subset. |
| `latest_report` | Read the most recent persisted report. |
| `archsentinel_list_languages` | List the language identifiers advertised by the configured ArchSentinel MCP server. |
| `archsentinel_check` | Diagnose the configured project's architecture without running preflight or saving a report. |
| `archsentinel_init` | Create `architecture.yaml` with ArchSentinel defaults without overwriting an existing file. |

`archsentinel_list_languages` takes `{}` and returns `{ "languages": [...] }`
as structured content, without analyzing the project. The ArchSentinel tools
require a version 2 `agentic-preflight.json` and a built ArchSentinel stdio
server. For a separate project used to try these tools, use this configuration
with your own absolute paths (use the native `node.exe` on Windows). The check
also requires the project's `architecture.yaml`.

```json
{
  "version": 2,
  "checks": {},
  "architecture": {
    "command": "/absolute/path/to/node",
    "args": ["/absolute/path/to/ArchSentinel/dist/mcp.js"],
    "language": "typescript"
  },
  "security": {
    "allowedExecutables": ["/absolute/path/to/node"],
    "maxTimeoutMs": 30000
  }
}
```

Call `archsentinel_check` with `{}` for a full static analysis in the configured
language, or pass `language` to select an advertised language. `changed: true`
selects Git working-tree changes; a `base` Git reference also enables change
analysis. Git options require upstream support. `semantic: true` also requires
upstream support and `architecture.allowSemantic: true` in trusted project
configuration (off by default). Semantic review can send source code to the
configured provider.

| ArchSentinel MCP build | Full static check | Git and semantic options on the direct check |
| --- | --- | --- |
| `0.3.0` at `ba2d2d9` | Pinned baseline for the real MCP integration in CI | Not supported |
| `0.4.0` at `5754ac9` | Real MCP integration verified locally | Git: `changed` and `base`. Semantic: `semantic: true` with operator opt-in and a configured provider |

Use `archsentinel_list_languages` for the languages advertised by your build.
The combined gate always runs a full static check, even on a build that supports
Git scope or semantic review.

Read `structuredContent.status`: `PASS` and `FAIL` are completed analyses and
both have `isError: false`. Technical failures have `isError: true` and return
`status: "ERROR"` with a normalized diagnostic once a language is selected.
Call `archsentinel_init` with `{}` to create `architecture.yaml` only if it
does not exist. It returns `{ "result": "created" }` or
`{ "result": "already-exists" }` as structured content. It does not run a check.
If initialization times out, inspect the file before calling again; the write
may have completed before the response was lost.

None of these tools accepts a root or launch override, or creates or replaces
the saved preflight report. They report that native architecture is not
configured in version 1 projects, without starting ArchSentinel.

### Running the combined preflight over MCP

With version 2, `list_checks` includes an entry with `name: "architecture"` and
`kind: "architecture"`, with no `command` or `args`. `run_preflight` with no
selection or with `{ "checks": [] }` runs all configured commands, then one
full static architecture check. An explicit selection runs only those checks:
`run_check({ "name": "architecture" })` runs architecture alone, and selecting
only commands records architecture as `NOT_SELECTED`.

`run_check` and `run_preflight` return the saved result in
`structuredContent.report`. Use `report.passed` for the overall outcome and
`report.architecture.status` to distinguish architectural `FAIL` from a
technical `ERROR`. Both fail the combined run and set `isError: true`.
`latest_report` reads the last saved v1 or v2 report without consulting the
current configuration. Reading a valid failed report is a successful call.
The independent ArchSentinel tools leave that report unchanged.

## Native architecture in the CLI

With the version 2 configuration above, `agentic-preflight check` runs the
configured commands and then one full static architecture check. To migrate
from a version 1 configuration, keep the other checks and remove any legacy
command that runs ArchSentinel before enabling the native `architecture` block.
The CLI rejects a version 2 configuration with both the native block and a
command named `architecture`.

Use `agentic-preflight check architecture` to run architecture alone, or
`agentic-preflight check test architecture` to run both. `check test` and
`test` run only the configured `test` command, when present, and record
architecture as `NOT_SELECTED`. A native `FAIL` or technical `ERROR` makes
`check` exit with `1` and preserves the command results in the new report.

The CLI saves `.agentic-preflight/latest-report.json` with the configuration's
version. Version 2 has a separate `architecture` section. The command
`agentic-preflight report` reads the version stored in the file without
consulting current configuration or rewriting it. It exits with `0` for any valid report,
even a failed run, and with `1` for an invalid or unsupported report.

## Skills

The `skills` directory contains provider-neutral workflows:

- `generate-tests` creates focused tests and verifies them.
- `review-changes` reviews a diff and runs deterministic gates.
- `preflight-pr` confirms readiness before a pull request.

Copy or reference these skills from the agent configuration used by your
project. They rely only on the MCP tools documented above.

## Spring Boot example

```bash
npm run build
AGENTIC_PREFLIGHT_ROOT="$PWD/examples/spring-boot-demo" \
  node dist/cli.js check
```

The example demonstrates Maven test and package checks without requiring any
private application code.

## TypeScript architecture fixture

`examples/archsentinel-demo` contains a minimal order use case. Its application
layer depends on domain; domain has no permitted layer dependencies. The
`architecture.yaml` contract declares these boundaries and code-quality limits.

Prepare the example with Node.js 20 or newer, Git and pnpm 10.27.0 available.
Cloning ArchSentinel requires repository access and working GitHub SSH credentials.
From the preflight repository root, choose a new absolute destination outside this
checkout whose parent directory already exists (POSIX shell):

```bash
npm ci
npm run build

export ARCHSENTINEL_ROOT="/absolute/path/to/new/ArchSentinel-f1"
git clone --no-checkout git@github.com:Snake12Doc/ArchSentinel.git "$ARCHSENTINEL_ROOT"
git -C "$ARCHSENTINEL_ROOT" checkout --detach ba2d2d92d45c69cbedb780b7faecf35c26a8ebf9
pnpm --dir "$ARCHSENTINEL_ROOT" install --frozen-lockfile
pnpm --dir "$ARCHSENTINEL_ROOT" build
export ARCHSENTINEL_CLI="$ARCHSENTINEL_ROOT/dist/cli.js"
```

This pins ArchSentinel 0.3.0 by commit and builds it separately, preserving any
existing ArchSentinel work. Provision pnpm before starting; Node.js installations
do not always include Corepack. Only preparation requires dependency downloads.

For a standalone architecture check, run from `examples/archsentinel-demo` with
the exported absolute CLI path:

```bash
node "$ARCHSENTINEL_CLI" check --language typescript --format json
```

The valid fixture produces `status: "PASS"` with no findings. The check runs
directly through ArchSentinel, using already installed dependencies. To check
the fixture's TypeScript from the preflight repository root after `npm ci`:

```bash
node node_modules/typescript/bin/tsc --project examples/archsentinel-demo/tsconfig.json
```

The fixture also defines `test`, `typecheck`, and `architecture` preflight checks.
After installing the root dependencies and building preflight, run all three from
the repository root (POSIX shell):

```bash
AGENTIC_PREFLIGHT_ROOT="$PWD/examples/archsentinel-demo" \
  node dist/cli.js check
```

`ARCHSENTINEL_CLI` is read by the example's wrapper script, not interpolated by
preflight. It must point to the separately built CLI above. The wrapper invokes
Node directly without a shell and preserves the architecture CLI's exit code.
The config contains no machine-specific paths and uses the root TypeScript/tsx
dependencies; the example therefore runs inside this repository checkout.
No package download occurs during the checks. The report is saved under the
example's `.agentic-preflight/latest-report.json`.

### Results and reports

The CLI has two levels of exit codes: preflight `check` returns `0` when every
selected check passes and `1` otherwise; each saved `results[]` entry retains the
external process's own `exitCode`. The following outcomes were verified with the
example and the pinned ArchSentinel CLI above:

| Scenario | Check `status` | Process `exitCode` | Diagnostic location | Preflight `check` exit | Latest report |
| --- | --- | --- | --- | --- | --- |
| Valid architecture | `passed` | `0` | Check stdout: JSON `PASS` | `0` | New, `passed: true` |
| Forbidden layer dependency | `failed` | `1` | Check stdout: JSON `FAIL`, including `HEX-001` | `1` | New, `passed: false` |
| Invalid architecture contract | `failed` | `2` | Check stderr: JSON `ERROR` of type `configuration` | `1` | New, `passed: false` |
| Executable cannot start, no prior report | No new result | — | Preflight CLI stderr: `Unable to run … ENOENT` | `1` | Absent |
| Executable cannot start, prior report exists | No new result | — | Preflight CLI stderr: `Unable to run … ENOENT` | `1` | Previous report unchanged |
| External check times out | `timed_out` | `null` in the captured POSIX run | Partial output in the check's stdout/stderr | `1` | New, `passed: false` |

Here, check stdout/stderr means the strings stored in the report, not preflight's
own terminal streams. Preflight writes human-readable summaries to CLI stdout;
for a non-passing check it also displays that check's stderr, or stdout if stderr
is empty. Thus the contract error JSON is stored in **check stderr** but displayed
on **preflight CLI stdout**. Successful check output remains in the report.
Preflight stdout is not a JSON report and the architecture JSON remains a string
inside the generic check result.

`timed_out` is the timeout indicator: its process code can be null or vary with
the platform and termination method. The timeout capture used a controlled
process, not a completed ArchSentinel review; partial output need not be JSON.
Remaining checks continue after a timeout. On POSIX the runner sends SIGTERM to
the process group, then schedules SIGKILL 500 ms later even if the immediate
process exits first. Windows uses `taskkill /t /f`.

An executable launch exception aborts before saving a new report; — above means
there is no process result, rather than a recorded null exit code. A previous
report may therefore still describe an older successful run. Check `startedAt`,
`finishedAt` and the selected results when reading `.agentic-preflight/latest-report.json`.
The `report` command only displays the stored run and returns `0` if it can read
it, even when `passed` is false; use `check`, not `report`, as a CI gate.

The JSON `PASS`/`FAIL`/`ERROR` meanings above belong to ArchSentinel in JSON mode.
Preflight does not interpret exit code `2` as a universal error category for all
tools; other commands or wrapper failures can return plain-text diagnostics.

## Security model

- MCP arguments can select check names, not executables or arguments.
- Every configured executable must appear in an explicit allowlist.
- Relative executable paths and symlinks cannot escape the project root;
  absolute paths must be explicitly allowlisted.
- Child processes run without a shell and with a configurable maximum timeout.
- Tool errors are sanitized and stdout is reserved for the MCP protocol.

The repository configuration remains trusted code. Review changes to
`agentic-preflight.json` before running checks from an untrusted branch.

## Development

Follow the [contribution instructions](AGENTS.md#ramas-y-contribución) for the same Git Flow used by
ArchSentinel: planned work starts in `feature/*` from `develop` and returns to
`develop` through a PR. `main` holds the stable production line.

A branch may contain several related work units that form one reviewable delivery.
Releases start from `develop` and target `main`; hotfixes start from `main`.
Both are synchronized back into `develop`. CI validates PR branch routes.
GitHub automatically deletes source branches after merging PRs. Release and
hotfix branches are retained until both integrations, as described in AGENTS.
Roadmaps and working notes remain local and are excluded from version control.

```bash
npm install
npm run check
```

The test suite covers configuration validation, success, failure and timeout
behavior, and a real MCP stdio client/server round trip.

The external ArchSentinel CLI integration tests are opt-in. To include them,
provide the absolute path to the separately built CLI described above:

```bash
ARCHSENTINEL_CLI="$ARCHSENTINEL_ROOT/dist/cli.js" npm run check
```

These tests copy the example into temporary directories and verify both a valid
project and a forbidden domain-to-infrastructure dependency. In the latter case,
functional tests and types still pass while the architecture gate fails. Without
`ARCHSENTINEL_CLI`, these integration cases are skipped; the normal suite remains
independent of an ArchSentinel installation. A configured invalid path fails setup.

The suite also checks invalid architecture contracts. See the
[result matrix](#results-and-reports) for exit codes, output streams and report
persistence. Launch-error and timeout tests use controlled processes and run
without an ArchSentinel installation, including previous-report preservation
and process startup/termination checks.

### Verify the native MCP integration from a clean checkout

Start in a fresh checkout of a Preflight revision that includes this suite.
Follow the [TypeScript fixture setup](#typescript-architecture-fixture) to run
`npm ci` and build ArchSentinel from the pinned commit with its frozen lockfile
in a separate directory. Then run this from the Preflight checkout root:

```bash
ARCHSENTINEL_CLI="${ARCHSENTINEL_ROOT:?Set the absolute ArchSentinel checkout path}/dist/cli.js" \
ARCHSENTINEL_MCP="$ARCHSENTINEL_ROOT/dist/mcp.js" \
  npm run check
```

The native suite copies `examples/archsentinel-demo` to temporary directories,
keeps `test` and `typecheck`, and replaces the legacy `checks.architecture`
command with the v2 `architecture` block. The agent-side client connects only
to Preflight; Preflight starts the pinned ArchSentinel MCP server. The suite
verifies `PASS`, `FAIL`, and `ERROR`, compares the immediate response, the saved
v2 report, and `latest_report`, and checks recovery and process cleanup.
The original example stays in v1. The checks run locally without a model
provider or its credentials. Without `ARCHSENTINEL_MCP`, the native cases are
skipped; a nonempty invalid path fails the suite.

The [first GitHub Actions run](https://github.com/Snake12Doc/ArchSentinel/actions/runs/49116479244)
passed all five real MCP cases with Preflight `2709dd2` and ArchSentinel
`ba2d2d9`. The manual workflow runs in the private ArchSentinel repository;
viewing its logs requires access to that repository.

## License

MIT
