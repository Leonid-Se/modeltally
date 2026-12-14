#!/usr/bin/env node
// Manual release verification (phase 0, installer-free by design):
//   node scripts/release.mjs --dry-run [--tag v0.0.1]
// Checks package.json version against the tag (when given), builds,
// packs, installs the tarball into a clean temp project and smokes
// the installed CLI. Nothing is published or tagged by this script.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const tagIndex = args.indexOf("--tag");
const tag = tagIndex >= 0 ? args[tagIndex + 1] : undefined;

function step(label, fn) {
  const started = Date.now();
  const result = fn();
  console.log(`[ok] ${label} (${Date.now() - started}ms)`);
  return result;
}

function run(cmd, cmdArgs, cwd) {
  if (process.platform === "win32") {
    // Node refuses to spawn .cmd shims without a shell (EINVAL), and
    // shell:true leaves arguments unescaped (DEP0190). Quote only
    // arguments that need it and invoke cmd.exe directly: the bare
    // `npm.cmd` token resolves via PATH.
    const quote = (a) =>
      /[\s"&|<>^%]/.test(String(a)) ? `"${String(a).replaceAll('"', '\\"')}"` : String(a);
    const line = [cmd, ...cmdArgs].map(quote).join(" ");
    return execFileSync("cmd.exe", ["/d", "/s", "/c", line], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  return execFileSync(cmd, cmdArgs, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const NODE = "node";

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
console.log(`release: modeltally@${pkg.version}${tag ? ` tag=${tag}` : ""} dryRun=${dryRun}`);

if (tag !== undefined) {
  const tagVersion = tag.replace(/^v/, "");
  if (tagVersion !== pkg.version) {
    console.error(`release: FAIL version mismatch package=${pkg.version} tag=${tag}`);
    process.exit(1);
  }
  console.log("[ok] version/tag agreement");
}

step("typecheck + lint + tests + build (npm run verify)", () => {
  run(npm, ["run", "verify"], root);
});

const tmp = mkdtempSync(join(tmpdir(), "modeltally-release-"));
try {
  const packJson = step("npm pack", () => {
    const out = run(npm, ["pack", "--json", "--pack-destination", tmp], root);
    const parsed = JSON.parse(out);
    const entry = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!entry?.filename) throw new Error(`npm pack returned no filename: ${out.slice(0, 400)}`);
    return entry;
  });
  const tarball = join(tmp, packJson.filename);
  step(`package contents (${packJson.files?.length ?? "?"} files)`, () => {
    const names = (packJson.files ?? []).map((f) => f.path);
    for (const required of ["dist/src/cli/main.js", "package.json", "README.md", "LICENSE"]) {
      if (!names.includes(required)) {
        throw new Error(`tarball is missing ${required}; got: ${names.join(", ")}`);
      }
    }
    if (names.some((n) => n.includes("opencode.db") || n.endsWith(".db") || n.includes("fixtures"))) {
      throw new Error(`tarball leaks local data/fixtures: ${names.join(", ")}`);
    }
  });

  const smokeDir = join(tmp, "smoke");
  mkdirSync(smokeDir, { recursive: true });
  step("clean install into temp project", () => {
    run(npm, ["init", "-y"], smokeDir);
    run(npm, ["install", "--ignore-scripts", tarball], smokeDir);
  });

  step("smoke: installed CLI --version + doctor", () => {
    const versionOut = run(
      NODE,
      [join(smokeDir, "node_modules", "modeltally", "dist", "src", "cli", "main.js"), "--version"],
      smokeDir,
    ).trim();
    if (versionOut !== pkg.version) {
      throw new Error(`--version returned ${versionOut}, expected ${pkg.version}`);
    }
    const missingDb = join(tmp, "does-not-exist", "opencode.db");
    const sidecar = join(tmp, "smoke-sidecar.db");
    const doctorOut = run(
      NODE,
      [
        join(smokeDir, "node_modules", "modeltally", "dist", "src", "cli", "main.js"),
        "doctor",
        "--db",
        missingDb,
        "--sidecar",
        sidecar,
      ],
      smokeDir,
    );
    const doctor = JSON.parse(doctorOut);
    // A missing explicit --db must never be reported as the chosen
    // source (on the owner's machine discovery falls back to the
    // real DB; on a clean CI machine it reports null).
    if (doctor.sourceDbPath === missingDb) {
      throw new Error("doctor reported the missing explicit DB as its source");
    }
    if (typeof doctor.deviceId !== "string") {
      throw new Error("doctor did not create a device id in the fresh sidecar");
    }
  });

  console.log("release: DRY-RUN OK — ready to tag manually");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
