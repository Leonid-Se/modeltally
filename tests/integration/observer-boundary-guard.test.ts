import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ALLOWED = "../../../src/adapters/sidecar/plugin-runtime.js";

/** Every import form that can reach a module, not just static `from`. */
function sidecarSpecs(text: string): string[] {
  const patterns = [
    /from\s+["']([^"']+)["']/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  return patterns
    .flatMap((re) => [...text.matchAll(re)].map((match) => match[1]!))
    .filter((spec) => spec.includes("adapters/sidecar"));
}

test("plugin source cannot import the writable sidecar adapter or sqlite", () => {
  const root = join(process.cwd(), "packages", "opencode-plugin", "src");
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
    );
  for (const file of walk(root).filter((name) => name.endsWith(".ts"))) {
    const text = readFileSync(file, "utf8");
    const name = file.slice(root.length + 1);
    assert.doesNotMatch(text, /node:sqlite|DatabaseSync/, name);
    // Exact allowlist: the plugin reaches the sidecar only through
    // this one module, never a lookalike path or another adapter file.
    for (const spec of sidecarSpecs(text)) {
      assert.equal(spec, ALLOWED, `${name}: ${spec}`);
    }
  }
});

test("the boundary detector sees require and dynamic import, not only from", () => {
  const bypasses = [
    'const s = require("../../../src/adapters/sidecar/sidecar.js");',
    'const s = await import("../../../src/adapters/sidecar/sidecar.js");',
    'const s = require("../../../src/adapters/sidecar/plugin-runtime-private.js");',
  ];
  for (const text of bypasses) {
    const specs = sidecarSpecs(text);
    assert.equal(specs.length, 1, text);
    assert.notEqual(specs[0], ALLOWED, text);
  }
});
