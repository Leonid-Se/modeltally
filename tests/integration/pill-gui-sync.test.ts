import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

test("runtime GUI copy matches the canonical packages/pill source", () => {
  const root = join(process.cwd(), "packages");
  const source = join(root, "pill", "gui");
  const target = join(root, "opencode-plugin", "gui");
  const visible = (dir: string) => readdirSync(dir).filter((n) => !n.startsWith(".")).sort();
  const files = visible(source);
  assert.deepEqual(visible(target), files);
  for (const name of files) {
    assert.equal(
      readFileSync(join(target, name), "utf8"),
      readFileSync(join(source, name), "utf8"),
      `${name} drifted from packages/pill/gui; run npm run sync:pill-gui`,
    );
  }
});
