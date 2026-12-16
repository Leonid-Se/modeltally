// Shared RPC contract for the quota indicator (tui-quota-indicator
// §5b): the server part registers it, UI parts (GUI/TUI) call it
// through their client. Portable JSON schemas only — the payload
// is the plain QuotaIndicatorState object; receivers validate it
// with the core `isQuotaIndicatorState` and render unknown on any
// mismatch, so schema strictness here is a wire sanity net, not
// the correctness boundary.

import { Rpc } from "@opencode/plugin/rpc";

const stateSchema = { type: "object" } as const;

export const QuotaIndicatorRpc = Rpc.define({
  id: "modeltally-indicator",
  methods: {
    getIndicator: {
      input: { type: "object", properties: {} },
      output: stateSchema,
    },
  },
  events: {
    changed: { schema: stateSchema },
  },
});
