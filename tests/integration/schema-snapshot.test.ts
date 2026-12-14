import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { REQUIRED_V2_COLUMNS } from "../../src/adapters/opencode-db/reader.js";

interface SchemaFixture {
  userVersion: number;
  tables: Record<string, Array<{ name: string }> | null>;
}

describe("committed V2 schema snapshot", () => {
  const fixture = JSON.parse(
    readFileSync(join(process.cwd(), "tests", "fixtures", "opencode-v2-schema.json"), "utf8"),
  ) as SchemaFixture;

  test("covers every column the reader gate requires", () => {
    for (const [table, required] of Object.entries(REQUIRED_V2_COLUMNS)) {
      const cols = fixture.tables[table];
      assert.ok(cols !== null && cols !== undefined, `fixture missing table ${table}`);
      const present = new Set(cols.map((c) => c.name));
      for (const col of required) {
        assert.ok(present.has(col), `${table} in fixture lacks required column ${col}`);
      }
    }
  });
});
