import { Rpc } from "@opencode/plugin/rpc";

const input = { type: "object" } as const;
const output = { type: "object" } as const;
export const ObserverRpc = Rpc.define({
  id: "modeltally-observer",
  methods: {
    launch: { input, output },
    heartbeat: { input, output },
    close: { input, output },
  },
  events: {},
});
