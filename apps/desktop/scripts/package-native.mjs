import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { stageConditionalTriageOwner } from "../../../scripts/vendor/hermes-owner-recovery/package.mjs";
import { nativeReleaseConfig } from "./native-release.mjs";
import { stampManagedMcpPackage } from "./managed-mcp-build.mjs";
import { windowsPreviewVersion } from "./windows-preview.mjs";

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const desktop = join(repository, "apps", "desktop");
const nodeVersion = (await readFile(join(repository, ".node-version"), "utf8")).trim();
const targets = { linux: "deb", win32: "nsis", darwin: "dmg" };
const target = targets[process.platform];
const windows = target === "nsis";
if (!target || !["x64", "arm64"].includes(process.arch) || process.version !== `v${nodeVersion}`) {
  throw new Error(`Package Praxis on Windows, Linux, or macOS with the pinned native Node.js ${nodeVersion} distribution.`);
}

const { values } = parseArgs({ options: { release: { type: "boolean" }, "preview-version": { type: "string" } } });
const release = values.release === true;
const previewVersion = values["preview-version"];
if (previewVersion !== undefined && (!release || !windows || process.arch !== "x64" || !windowsPreviewVersion.test(previewVersion))) {
  throw new Error("Use --preview-version 0.1.1-preview.RUN.ATTEMPT with a Windows x64 release build.");
}
const updater = previewVersion ? JSON.parse(await readFile(join(desktop, "src-tauri/windows-preview.json"), "utf8")) : undefined;

const nodeBin = dirname(process.execPath);
const nodeRoot = windows ? nodeBin : dirname(nodeBin);
const npm = process.env.npm_execpath ??
  join(nodeRoot, windows ? "node_modules" : "lib/node_modules", "npm/bin/npm-cli.js");
const tauri = createRequire(import.meta.url).resolve("@tauri-apps/cli/tauri.js");
const run = (script, args, cwd, env = process.env) => execFileSync(process.execPath, [script, ...args], { cwd, env, stdio: "inherit" });
const workspace = await mkdtemp(join(tmpdir(), "praxis-desktop-package-"));
try {
  run(npm, ["run", "build"], repository);
  const { bundleDesktopAxiom, bundleDesktopImportPython } = await import("../../../scripts/desktop/setup-downloads.mjs");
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
  // The optional project-preparation adapter uses the npm shipped with this exact Node distribution.
  const npmRoot = join(nodeRoot, windows ? "node_modules" : "lib/node_modules", "npm");
  const bundledNpm = join(host, "bin", "node_modules", "npm");
  await mkdir(bundledNpm, { recursive: true });
  await cp(npmRoot, bundledNpm, { recursive: true });
  await cp(join(workspace, "packages", "shell"), join(host, "app"), { recursive: true });
  await cp(join(workspace, "node_modules"), join(host, "node_modules"), {
    recursive: true,
    dereference: true,
    filter: (source) => source !== join(workspace, "node_modules", ".bin"),
  });

  const setup = join(host, "setup");
  await mkdir(setup);
  const setupFiles = {
    hermes: [
      "agent-import.py", "codex-models.py", "dispatcher-transfer.py", "install-manager.mjs",
      "install-worker.mjs", "managed-mcp-owner.py", "manager-context.py", "manager-owner.py",
      "manager-skill-ticket.md", "manager-skills.py", "manager-soul.md", "profile-setup.mjs",
      "gateway-absence.py", "worker-qualification.py", "worker-soul.md", "workspace-init.md",
    ],
    desktop: [
      "dispatcher-transfer.mjs", "jira-codex.mjs", "jira-import.mjs", "jira-mirror.mjs",
      "manager-activation.mjs", "setup-agent-import-apply.mjs", "setup-dispatcher-transfer.mjs",
      "setup-downloads.mjs", "setup-guided-worker.mjs", "setup-hermes.mjs", "setup-import.mjs",
      "setup-manager-profile.mjs", "setup-mcp.mjs", "setup-models.mjs", "setup-policy.mjs",
      "setup-profiles.mjs", "setup-providers.mjs", "setup-recovery.mjs", "setup-runtime-destination.mjs",
      "setup-gateway-recovery.mjs", "setup-manager-receipt.mjs", "setup-runtime.mjs", "setup-shared-codex.mjs", "setup.mjs",
    ],
  };
  for (const [group, files] of Object.entries(setupFiles)) {
    await mkdir(join(setup, group));
    for (const file of files) {
      await cp(join(repository, "scripts", group, file), join(setup, group, file));
    }
  }
  // Preserve the installed commands referenced by existing setup instructions.
  for (const role of ["manager", "worker"]) {
    await writeFile(join(setup, `install-hermes-${role}.mjs`),
      `import { main } from "./hermes/install-${role}.mjs";\nawait main();\n`);
  }
  const importer = join(setup, "vendor", "hermes-agent-importers");
  await mkdir(importer, { recursive: true });
  for (const file of ["importer.py", "sync.py", "LICENSE", "PIN"]) {
    await cp(join(repository, "scripts", "vendor", "hermes-agent-importers", file), join(importer, file));
  }
  await stageConditionalTriageOwner(setup);
  const companion = join(setup, "vendor", "hermes-recovery-companion");
  await mkdir(companion);
  for (const file of ["pin.json", "helper.py", "owner-extension.py"]) {
    await cp(join(repository, "scripts", "vendor", "hermes-recovery-companion", file), join(companion, file));
  }
  await stampManagedMcpPackage(host);
  await bundleDesktopAxiom(workspace, join(setup, "axiom"));
  await bundleDesktopImportPython(workspace, join(setup, "import"));

  const bundle = JSON.stringify({
    ...nativeReleaseConfig(target, release),
    ...(previewVersion ? { version: previewVersion, plugins: { updater } } : {}),
    bundle: { resources: { [host]: "host" } },
  });
  const profile = release ? [] : ["--debug"];
  // Tauri checks CI separately from --ci when deciding whether to automate Finder.
  const env = target === "dmg" ? { ...process.env, CI: "true" } : process.env;
  run(tauri, ["build", ...profile, "--bundles", target, "--ci", "--config", bundle, "--", "--locked"], desktop, env);
} finally {
  await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
