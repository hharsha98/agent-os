// Bundles the local command (server/runtime/mcp/stdio.mjs) into ONE self-contained file with no dependencies, no
// secrets and no absolute paths in it. It is written to two places:
//   build/server/agent-os-mcp.mjs    next to server.mjs, for the desktop app (scripts/build-server-bundle.mjs)
//   plugin/server/agent-os-mcp.mjs   the copy the plug-in ships; a test fails when it differs from a fresh build
//
// It can run on its own, without the rest of the server build:
//   node scripts/build-mcp-stdio.mjs
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const STDIO_ENTRY = path.join(root, "server", "runtime", "mcp", "stdio.mjs");
export const PLUGIN_COPY = path.join(root, "plugin", "server", "agent-os-mcp.mjs");

// The bundle as text. Same source in, same text out: nothing in it depends on the date, the folder it was built in or the computer.
export async function bundleMcpStdio() {
  const result = await build({
    entryPoints: [STDIO_ENTRY],
    absWorkingDir: root,
    write: false,
    outfile: "agent-os-mcp.mjs",
    platform: "node",
    format: "esm",
    // The plug-in runs it with the Node the person has, so it is built for an older one than the app's own.
    target: "node20",
    bundle: true,
    legalComments: "none",
    logLevel: "silent"
  });
  return result.outputFiles[0].text;
}

// Writes the bundle to each file in `outFiles` (folders are made). Returns the text.
export async function buildMcpStdio({ outFiles = [PLUGIN_COPY] } = {}) {
  const text = await bundleMcpStdio();
  for (const file of outFiles) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  return text;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = await buildMcpStdio();
  console.log(`MCP stdio program written to ${path.relative(root, PLUGIN_COPY)} (${text.length} bytes)`);
}
