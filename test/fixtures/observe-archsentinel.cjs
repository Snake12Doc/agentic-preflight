const { appendFileSync, existsSync, writeFileSync } = require("node:fs");

appendFileSync("archsentinel-processes.log", `${process.pid}\n`);

if (existsSync("hold-architecture-response")) {
  const write = process.stdout.write;
  process.stdout.write = function (chunk, ...args) {
    const result = JSON.parse(chunk).result?.structuredContent;
    if (result?.status === "PASS") {
      // Hold the real result off the wire and stay alive until Preflight closes us.
      writeFileSync("archsentinel-response-held", String(process.pid));
      setInterval(() => {}, 1_000);
      return true;
    }
    return write.call(this, chunk, ...args);
  };
}
