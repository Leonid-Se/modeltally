// Compiled-plugin smoke check: loads the compiled server entry and
// resolves the Psychoscript GUI manifest the desktop host (2.6.1+)
// reads. Asserts the server plugin shape, the manifest contract and
// that the GUI source files the manifest points at exist.
// Run via `npm run verify:plugin-compiled` after `npm run build`.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Host } from "@opencode/plugin/host";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const serverPackageDir = join(root, "packages", "opencode-plugin");
const guiPackageDir = join(root, "packages", "pill");

const server = (await import(pathToFileURL(join(root, "dist", "packages", "opencode-plugin", "src", "index.js")).href)).default;
assert.equal(server.id, "modeltally");
assert.equal(typeof server.setup, "function");

const serverEntries = Host.resolve({ directory: serverPackageDir.replaceAll("\\", "/") });
assert.ok(serverEntries.server?.endsWith("src/index.ts"), `unexpected server entry: ${String(serverEntries.server)}`);
const entries = Host.resolve({ directory: guiPackageDir.replaceAll("\\", "/") });
// 2.6.x resolves the GUI part to a descriptor ({format, manifest});
// older SDKs returned the path string.
const gui = entries.gui;
const guiManifest = typeof gui === "string" ? gui : gui?.manifest;
assert.ok(
  typeof gui === "string" ? gui.endsWith("plugin.toml") : gui?.format === "psychoscript",
  `unexpected gui entry: ${JSON.stringify(gui)}`,
);
assert.ok(guiManifest?.endsWith("plugin.toml"), `unexpected gui manifest: ${String(guiManifest)}`);
const manifest = readFileSync(join(guiPackageDir, "gui", "plugin.toml"), "utf8");
assert.match(manifest, /^id = "modeltally-pill"$/m);
assert.match(manifest, /^contract = "\d+\.\d+"$/m);
assert.match(manifest, /^capabilities = \[.*"server-write".*\]$/m);
assert.ok(existsSync(join(guiPackageDir, "gui", "init.js")), "GUI init.js missing");

console.log("verify:plugin-compiled ok (server entry + Psychoscript GUI manifest)");
