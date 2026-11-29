import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleDesktopAxiom } from "../../../scripts/desktop-setup-downloads.mjs";

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const desktop = join(repository, "apps", "desktop");
const nodeVersion = (await readFile(join(repository, ".node-version"), "utf8")).trim();
const targets = { linux: "deb", win32: "nsis", darwin: "dmg" };
const target = targets[process.platform];
const windows = target === "nsis";
if (!target || !["x64", "arm64"].includes(process.arch) || process.version !== `v${nodeVersion}`) {
  throw new Error(`Package Praxis on Windows, Linux, or macOS with the pinned native Node.js ${nodeVersion} distribution.`);
}

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--release")) {
  throw new Error("Usage: npm run package:native --workspace @praxis/desktop -- [--release]");
}
const release = args[0] === "--release";

const nodeBin = dirname(process.execPath);
const nodeRoot = windows ? nodeBin : dirname(nodeBin);
const npm = process.env.npm_execpath ??
  join(nodeRoot, windows ? "node_modules" : "lib/node_modules", "npm/bin/npm-cli.js");
const tauri = createRequire(import.meta.url).resolve("@tauri-apps/cli/tauri.js");
const run = (script, args, cwd) => execFileSync(process.execPath, [script, ...args], { cwd, stdio: "inherit" });
const workspace = await mkdtemp(join(tmpdir(), "praxis-desktop-package-"));
try {
  run(npm, ["run", "build"], repository);
  await cp(join(repository, "package.json"), join(workspace, "package.json"));
  await cp(join(repository, "package-lock.json"), join(workspace, "package-lock.json"));
  for (const group of ["apps", "packages"]) {
    for (const entry of await readdir(join(repository, group), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const source = join(repository, group, entry.name);
      const target = join(workspace, group, entry.name);
      await mkdir(target, { recursive: true });
      await cp(join(source, "package.json"), join(target, "package.json"));
    }
  }
  run(npm, ["ci", "--omit=dev", "--ignore-scripts", "--workspace", "@praxis/shell"], workspace);

  for (const name of await readdir(join(workspace, "node_modules", "@praxis"))) {
    const source = join(repository, "packages", name);
    const target = join(workspace, "packages", name);
    await cp(join(source, "dist"), join(target, "dist"), { recursive: true });
    if ((await readdir(source)).includes("web")) {
      await cp(join(source, "web"), join(target, "web"), { recursive: true });
    }
  }

  const host = join(workspace, "host");
  await mkdir(join(host, "bin"), { recursive: true });
  await cp(process.execPath, join(host, "bin", windows ? "node.exe" : "node"));
  await cp(join(nodeRoot, "LICENSE"), join(host, "bin", "LICENSE"));
  await cp(join(workspace, "packages", "shell"), join(host, "app"), { recursive: true });
  await cp(join(workspace, "node_modules"), join(host, "node_modules"), {
    recursive: true,
    dereference: true,
    filter: (source) => source !== join(workspace, "node_modules", ".bin"),
  });

  const setup = join(host, "setup");
  await mkdir(setup);
  for (const file of [
    "install-hermes-manager.mjs", "install-hermes-worker.mjs", "hermes-profile-setup.mjs",
    "hermes-manager-soul.md", "hermes-worker-soul.md", "desktop-setup.mjs",
    "desktop-setup-downloads.mjs", "desktop-setup-profiles.mjs", "desktop-setup-providers.mjs", "desktop-setup-runtime.mjs",
    "desktop-setup-shared-codex.mjs", "desktop-setup-policy.mjs",
    "desktop-setup-hermes.mjs", "desktop-setup-models.mjs", "hermes-codex-models.py", "hermes-manager-context.py",
  ]) {
    await cp(join(repository, "scripts", file), join(setup, file));
  }
  await bundleDesktopAxiom(workspace, join(setup, "axiom"));

  const bundle = JSON.stringify({
    ...(release && target === "deb" ? { version: "1.0.0" } : {}),
    bundle: { resources: { [host]: "host" } },
  });
  const profile = release ? [] : ["--debug"];
  run(tauri, ["build", ...profile, "--bundles", target, "--ci", "--config", bundle, "--", "--locked"], desktop);
} finally {
  await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
