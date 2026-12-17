// Compiled-plugin smoke check: loads the compiled server entry, the
// Psychoscript GUI manifest the desktop host (2.6.1+) reads, and the
// legacy CommonJS bundle kept for the gui.tsx unit harness. Asserts
// the server plugin shape, the manifest contract, and that the legacy
// bundle's default export is a Plugin.define config with setup.
// Run via `npm run verify:plugin-compiled` after `npm run build`.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Host } from "@opencode/plugin/host";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const packageDir = join(root, "packages", "opencode-plugin");

const server = (await import(pathToFileURL(join(root, "dist", "packages", "opencode-plugin", "src", "index.js")).href)).default;
assert.equal(server.id, "modeltally");
assert.equal(typeof server.setup, "function");

const bundlePath = join(packageDir, "dist", "gui-experimental.cjs");
assert.ok(existsSync(bundlePath), "legacy GUI bundle missing (run npm run build:gui)");

const entries = Host.resolve({ directory: packageDir.replaceAll("\\", "/") });
// The host loads the Psychoscript manifest; the legacy .cjs is ignored.
assert.ok(entries.gui?.endsWith("plugin.toml"), `unexpected gui entry: ${String(entries.gui)}`);
assert.ok(entries.server?.endsWith("src/index.ts"), `unexpected server entry: ${String(entries.server)}`);
const manifest = readFileSync(join(packageDir, "gui", "plugin.toml"), "utf8");
assert.match(manifest, /^id = "modeltally"$/m);
assert.match(manifest, /^contract = "\d+\.\d+"$/m);
assert.match(manifest, /^capabilities = \[.*"server-write".*\]$/m);
assert.ok(existsSync(join(packageDir, "gui", "init.js")), "GUI init.js missing");

const provided = new Map([
  ["@opencode/plugin/gui", await import("@opencode/plugin/gui")],
  ["@opencode/plugin/rpc", await import("@opencode/plugin/rpc")],
]);
const moduleRecord = Module;
const originalLoad = moduleRecord._load;
let guiMod;
try {
  moduleRecord._load = function (...args) {
    const request = args[0];
    if (typeof request === "string" && provided.has(request)) return provided.get(request);
    return originalLoad.apply(this, args);
  };
  guiMod = createRequire(import.meta.url)(bundlePath);
} finally {
  moduleRecord._load = originalLoad;
}
assert.equal(typeof guiMod?.default?.setup, "function", "GUI bundle default export has no setup()");

console.log("verify:plugin-compiled ok (server entry + Psychoscript manifest + legacy GUI bundle load)");
