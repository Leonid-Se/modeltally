# modeltally-pill

Owns the **dependency-free quota indicator contract** consumed by the
provider and every UI surface (GUI pill, TUI slot, a future standalone
widget). `src/contract.ts` has no imports on purpose.

## GUI

`gui/` is the Psychoscript window half (`init.js` + `plugin.toml`, manifest id
`modeltally-pill`). The host config lists this package as its own plugin entry
alongside `packages/opencode-plugin` (the server half), because OpenCode
resolves one GUI manifest per configured package.

GUI-relevant options (`mode`, `indicatorStyle`, `indicatorPollSeconds`,
`indicatorHostFallback`, `observationEnabled`) are read from this entry's
`options`; server-only options stay on the server entry. There is no runtime
copy and no sync step: this directory is the only GUI source.
