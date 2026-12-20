// Inert server half of the pill package.
//
// The host loads a server entry for every configured plugin package, even
// when the package exists for its GUI part. The real quota server lives in
// `packages/opencode-plugin`; this one registers nothing.
export default {
  id: "modeltally-pill",
  setup(): () => void {
    return () => {};
  },
};
