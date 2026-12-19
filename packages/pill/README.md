# @modeltally/pill

Owns the **dependency-free quota indicator contract** consumed by the
provider and every UI surface (GUI pill, TUI slot, a future standalone
widget). `src/contract.ts` has no imports on purpose.

## Why the GUI runtime is not here yet

The Psychoscript window half (`gui/init.js` + `plugin.toml`) still lives in
`packages/opencode-plugin/gui`. OpenCode resolves **one GUI manifest per
plugin package**, and that package is the one configured and approved on the
host. Moving the runtime GUI into this package needs one of:

- a second plugin entry in the host config (and a fresh approval), or
- host support for a GUI manifest that points across packages.

Until then this package is the intended home of the GUI and the actual home
of the contract. The plugin package re-exports the contract from here.
