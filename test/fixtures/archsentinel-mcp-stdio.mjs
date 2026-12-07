import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const scenario = JSON.parse(process.argv[2]);
if (scenario.resistClose) {
  setInterval(() => {}, 1_000);
  if (process.platform !== "win32") process.on("SIGTERM", () => {});
}
writeFileSync("server.pid", String(process.pid));
if (scenario.environmentProbe) {
  const observed = Object.fromEntries(Object.entries(scenario.environmentProbe).map(([key, expected]) => [
    key,
    { present: process.env[key] !== undefined, matches: process.env[key] === expected },
  ]));
  writeFileSync("environment-probe.json", JSON.stringify(observed));
}
if (scenario.extraArgument !== undefined) {
  writeFileSync("argument-probe.json", JSON.stringify(process.argv[3] === scenario.extraArgument));
}

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  appendFileSync("requests.log", `${JSON.stringify(request)}\n`);
  if (request.id === undefined) continue;
  const operation = request.method === "tools/call" ? request.params.name : request.method;
  if (operation === scenario.stallOn) continue;

  const envelope = { jsonrpc: "2.0", id: request.id };
  switch (request.method) {
    case "initialize":
      process.stdout.write(`${JSON.stringify({
        ...envelope,
        result: {
          protocolVersion: scenario.protocolVersion ?? request.params.protocolVersion,
          capabilities: scenario.noTools ? {} : { tools: {} },
          serverInfo: { name: "archsentinel", version: "0.3.0" },
        },
      })}\n`);
      break;
    case "tools/list": {
      if (scenario.pageDelayMs) await delay(scenario.pageDelayMs);
      const result = scenario.pages
        ? (request.params?.cursor
          ? { tools: scenario.tools.slice(1) }
          : { tools: scenario.tools.slice(0, 1), nextCursor: "page-2" })
        : { tools: scenario.tools };
      process.stdout.write(`${JSON.stringify({ ...envelope, result })}\n`);
      break;
    }
    case "tools/call": {
      const { name, arguments: args } = request.params;
      if (name === "archsentinel_list_languages") {
        const result = scenario.languageResult ?? {
          content: [],
          structuredContent: { languages: ["typescript"] },
        };
        process.stdout.write(`${JSON.stringify({ ...envelope, result })}\n`);
        break;
      }
      if (name === "archsentinel_check") {
        if (scenario.exitOnCheck) process.exit(0);
        const result = scenario.checkResult ?? { content: [] };
        process.stdout.write(`${JSON.stringify({ ...envelope, result })}\n`);
        break;
      }
      if (name === "archsentinel_init") {
        let result = scenario.initResult;
        if (result === undefined) {
          let outcome = "created";
          try {
            writeFileSync(join(args.project_root, "architecture.yaml"), "version: 1\n", { flag: "wx" });
          } catch (error) {
            if (error.code !== "EEXIST") throw error;
            outcome = "already-exists";
          }
          result = { content: [], structuredContent: { result: outcome } };
        }
        process.stdout.write(`${JSON.stringify({ ...envelope, result })}\n`);
        break;
      }
      process.stdout.write(`${JSON.stringify({
        ...envelope,
        error: { code: -32601, message: "Unexpected tool in stdio fixture." },
      })}\n`);
      break;
    }
    default:
      process.stdout.write(`${JSON.stringify({
        ...envelope,
        error: { code: -32601, message: "Unexpected method in discovery fixture." },
      })}\n`);
  }
}
