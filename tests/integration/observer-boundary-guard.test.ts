import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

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
    const sidecarImports = [...text.matchAll(/from\s+["']([^"']*adapters\/sidecar[^"']*)["']/g)]
      .map((match) => match[1]);
    for (const spec of sidecarImports) {
      assert.equal(spec, "../../../src/adapters/sidecar/plugin-runtime.js", `${name}: ${spec}`);
    }
  }
});
