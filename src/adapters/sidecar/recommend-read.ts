import { openSidecar } from "./sidecar.js";

/** Read-only recommendation input; never exposes the writable store. */
export function readRecommendationInputs(path: string) {
  const opened = openSidecar(path, { create: false, readOnly: true });
  try {
    return opened.database.transaction((tx) => ({
      outcomes: opened.store.listOutcomes(tx, 100_001),
      snapshots: opened.store.listLatestSnapshots(tx),
    }));
  } finally { opened.database.close(); }
}
