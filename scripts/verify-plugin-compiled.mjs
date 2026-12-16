// Compiled-plugin smoke check: loads the compiled server entry and
// the committed GUI bundle the way the desktop host loads it (as a
// CommonJS module whose "@opencode/plugin/gui" and
// "@opencode/plugin/rpc" imports resolve to the installed SDK
// instances). Asserts the server plugin shape and that the GUI
// bundle's default export is a Plugin.define config with setup.
// Run via `npm run verify:plugin-compiled` after `npm run build`.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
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
assert.ok(existsSync(bundlePath), "GUI bundle missing (run npm run build:gui)");

const entries = Host.resolve({ directory: packageDir.replaceAll("\\", "/") });
assert.ok(entries.gui?.endsWith("gui-experimental.cjs"), `unexpected gui entry: ${String(entries.gui)}`);
assert.ok(entries.server?.endsWith("src/index.ts"), `unexpected server entry: ${String(entries.server)}`);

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

console.log("verify:plugin-compiled ok (server entry + GUI bundle load)");
