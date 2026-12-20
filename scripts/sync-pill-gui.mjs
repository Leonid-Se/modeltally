// Copies the canonical pill GUI (packages/pill/gui) into the runtime
// plugin package (packages/opencode-plugin/gui). OpenCode resolves one GUI
// manifest per configured plugin package, so the runtime copy stays until
// the host config is split into a second plugin entry. A test asserts the
// copy is byte-identical; edit the source in packages/pill/gui and run
// `npm run sync:pill-gui`.
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = join(process.cwd(), "packages");
const source = join(root, "pill", "gui");
const target = join(root, "opencode-plugin", "gui");
mkdirSync(target, { recursive: true });
const files = readdirSync(source).filter((name) => !name.startsWith("."));
for (const name of files) {
  copyFileSync(join(source, name), join(target, name));
}
console.log(`synced ${files.length} GUI file(s) -> ${target}`);
