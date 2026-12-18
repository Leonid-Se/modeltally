import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

test("plugin source cannot import the writable sidecar adapter or sqlite", () => {
  const root = join(process.cwd(), "packages", "opencode-plugin", "src");
  for (const name of readdirSync(root).filter((file) => file.endsWith(".ts"))) {
    const text = readFileSync(join(root, name), "utf8");
    assert.doesNotMatch(text, /adapters\/sidecar\/sidecar/, name);
    // The plugin reaches the sidecar only through the one narrow
    // composition module, never an adapter file directly.
    assert.doesNotMatch(text, /adapters\/sidecar\/(?!plugin-runtime)/, name);
    assert.doesNotMatch(text, /node:sqlite|DatabaseSync/, name);
  }
});
