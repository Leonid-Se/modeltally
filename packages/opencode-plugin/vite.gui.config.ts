import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { gui } from "@opencode/plugin/gui/vite";

// Builds the committed ./gui-experimental bundle (dist/gui-experimental.cjs).
// Run from the repo root: npm run build:gui
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [gui()],
});
