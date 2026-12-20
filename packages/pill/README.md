# @modeltally/pill

Owns the **dependency-free quota indicator contract** consumed by the
provider and every UI surface (GUI pill, TUI slot, a future standalone
widget). `src/contract.ts` has no imports on purpose.

## GUI

`gui/` is the canonical Psychoscript window half (`init.js` + `plugin.toml`).

OpenCode resolves **one GUI manifest per configured plugin package**, and the
host is configured with `packages/opencode-plugin`. The runtime copy in
`packages/opencode-plugin/gui` is therefore generated:

```powershell
npm run sync:pill-gui
```

Edit only `packages/pill/gui`; a test asserts the runtime copy is
byte-identical. A true host-level split needs a second plugin entry (and a
fresh approval), or host support for a manifest that points across packages.
