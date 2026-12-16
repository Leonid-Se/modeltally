// Seeds a catalog snapshot carrying privacy attributes so
// recommend eligibility can classify models in integration tests.
import { randomBytes } from "node:crypto";
import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import { createUlid } from "../../src/domain/identity.js";
import type { CatalogSourceKind } from "../../src/core/catalog.js";

export function seedPrivacySnapshot(
  sidecarPath: string,
  input: {
    readonly sourceKind: CatalogSourceKind;
    readonly fetchedAtMs?: number;
    readonly models: readonly {
      readonly providerId: string;
      readonly modelId: string;
      readonly canonicalId?: string;
      readonly aliases?: readonly string[];
      readonly privacy?: {
        readonly training?: boolean;
        readonly zdr?: boolean;
        readonly limitedRegions?: boolean;
      };
    }[];
  },
): void {
  const fetchedAtMs = input.fetchedAtMs ?? Date.now();
  const opened = openSidecar(sidecarPath, { create: true });
  try {
    opened.database.transaction((tx) => {
      opened.store.saveSnapshot(tx, {
        id: createUlid(fetchedAtMs, randomBytes(10)),
        sourceKind: input.sourceKind,
        sourceUrl: "test://privacy-seed",
        fetchedAtMs,
        contentHash: `privacy-seed-${randomBytes(4).toString("hex")}`,
        models: input.models.map((m) => ({
          providerId: m.providerId,
          modelId: m.modelId,
          ...(m.canonicalId !== undefined ? { canonicalId: m.canonicalId } : {}),
          aliases: m.aliases ?? [],
          rates: [],
          timeMultipliers: [],
          ...(m.privacy !== undefined ? { privacy: m.privacy } : {}),
        })),
      });
    });
  } finally {
    opened.database.close();
  }
}
