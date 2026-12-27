// A stand-in for the plug-in's server bundle (server.mjs), for the self-start tests: it only logs how it was started, writes
// the connection file after FAKE_DELAY_MS and answers ping and tools/call. It is NOT Agent OS.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const home = process.env.AGENT_OS_HOME;
const bundle = JSON.parse(fs.readFileSync(path.join(here, "bundle.json"), "utf8"));
const mode = process.env.FAKE_MODE || "";
fs.appendFileSync(
  path.join(home, "starts.log"),
  `${JSON.stringify({
    pid: process.pid,
    script: fileURLToPath(import.meta.url),
    version: bundle.version,
    env: {
      startedBy: process.env.AGENT_OS_STARTED_BY,
      port: process.env.PORT,
      packaged: process.env.AGENT_OS_PACKAGED,
      staticDir: process.env.AGENT_OS_STATIC_DIR,
      envFile: process.env.AGENT_OS_ENV_FILE,
      pluginApp: process.env.AGENT_OS_PLUGIN_APP,
      home: process.env.AGENT_OS_HOME,
      path: process.env.PATH,
      openPage: process.env.AGENT_OS_OPEN_PAGE
    },
    secretNames: Object.keys(process.env).filter((name) => /^(CLAUDE|CODEX|ANTHROPIC_|OPENAI_)|^(HERMES_)?AGENT_OS_.*(TOKEN|SECRET|KEY|PASSWORD)/i.test(name))
  })}\n`
);
if (fs.existsSync(path.join(home, "crash-on-start"))) process.exit(3);
// "no-connection": it runs, but writes no connection file (the switch is off, or it hangs).
const silent = fs.existsSync(path.join(home, "no-connection"));
const key = `aos_local_${"k".repeat(40)}`;
const file = path.join(home, "mcp-connection.json");
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    if (req.headers.authorization !== `Bearer ${key}`) {
      res.writeHead(401).end();
      return;
    }
    const message = JSON.parse(body || "{}");
    const busy = fs.existsSync(path.join(home, "busy"));
    let result = {};
    if (message.method === "ping") result = { _meta: { "agent-os/server": { version: bundle.version, startedBy: fs.existsSync(path.join(home, "as-app")) ? "app" : "plugin", busy } } };
    else if (message.method === "agent-os/open-page") result = { opened: !fs.existsSync(path.join(home, "no-open")) };
    else if (message.method === "tools/call") result = { content: [{ type: "text", text: `fake answered ${message.params?.name} from ${bundle.version}` }] };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
});
server.listen(0, "127.0.0.1", () => {
  if (silent) return;
  setTimeout(() => {
    const text = JSON.stringify({ version: 1, url: `http://127.0.0.1:${server.address().port}/mcp`, key, pid: process.pid, startedAt: new Date().toISOString() });
    fs.writeFileSync(file, text, { mode: 0o600 });
  }, Number(process.env.FAKE_DELAY_MS || 300));
});
const bye = () => {
  try {
    fs.unlinkSync(file);
  } catch {
    // already gone
  }
  process.exit(0);
};
process.on("SIGTERM", bye);
process.on("SIGINT", bye);
