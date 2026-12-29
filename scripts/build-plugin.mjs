#!/usr/bin/env node
// Builds the complete plug-in into build/plugin/ (git-ignored, so no bundle is ever committed):
//   everything in plugin/                      the connection, the skill, the hooks, the start script
//   server/app/                                the server bundle the start script's program starts by itself
//                                              (server.mjs, web page, node-pty for EVERY system that has one)
//   .claude-plugin/marketplace.json            so build/plugin can be added as a local marketplace:
//                                              claude plugin marketplace add <path to build/plugin>
// The server part is built for Node 22 and newer: the plug-in runs with whatever Node the person has.
// It reuses scripts/build-server-bundle.mjs (one place knows how the bundle is made) and needs `npm run build` first.
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildServerBundle } from "./build-server-bundle.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PLUGIN_SOURCE = path.join(root, "plugin");
export const PLUGIN_OUT = path.join(root, "build", "plugin");

export async function buildPlugin({ outDir = PLUGIN_OUT } = {}) {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  // The folder as it is in git, without a stray bundle or a Mac's folder notes.
  await cp(PLUGIN_SOURCE, outDir, {
    recursive: true,
    filter: (file) => {
      const relative = path.relative(PLUGIN_SOURCE, file).split(path.sep).join("/");
      return path.basename(file) !== ".DS_Store" && relative !== "server/app";
    }
  });
  // The licences ask that their text travels with the software.
  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) await cp(path.join(root, name), path.join(outDir, name));
  // mcpCopies: [] — the program next to the script is the one in plugin/, which a test keeps equal to a fresh build.
  const built = await buildServerBundle({
    outDir: path.join(outDir, "server", "app"),
    everyPlatform: true,
    nodeTarget: "node22",
    nodeRange: ">=22",
    mcpCopies: []
  });
  // A copy keeps the start script runnable (cp keeps the mode, this makes sure of it).
  await chmod(path.join(outDir, "server", "start.sh"), 0o755).catch(() => {});
  const pluginJson = JSON.parse(await readFile(path.join(PLUGIN_SOURCE, ".claude-plugin", "plugin.json"), "utf8"));
  await writeFile(
    path.join(outDir, ".claude-plugin", "marketplace.json"),
    `${JSON.stringify(
      {
        name: "agent-os",
        description: "The Agent OS plug-in",
        owner: { name: "Agent OS" },
        plugins: [{ name: "agent-os", source: "./", description: pluginJson.description }]
      },
      null,
      2
    )}\n`
  );
  return { outDir, version: built.version };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!existsSync(path.join(root, "dist"))) {
    console.error("dist/ is missing. Run `npm run build` first, then retry `npm run build:plugin`.");
    process.exit(1);
  }
  buildPlugin()
    .then(({ outDir }) => console.log(`Plug-in written to ${path.relative(root, outDir)}/`))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
