import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export const windowsPreviewVersion = /^0\.1\.1-preview\.(?:0|[1-9][0-9]*)\.[1-9][0-9]*$/;

async function prepareManifest(version, revision, installer) {
  const name = `Praxis_${version}_x64-setup.exe`;
  if (!windowsPreviewVersion.test(version) || !/^[0-9a-f]{40}$/.test(revision) || basename(installer) !== name) {
    throw new Error("Supply the preview version, source revision, and matching Windows x64 installer.");
  }
  const { endpoints: [feed] } = JSON.parse(await readFile(new URL("../src-tauri/windows-preview.json", import.meta.url), "utf8"));
  const signature = (await readFile(installer + ".sig", "utf8")).trim();
  if (!/^[A-Za-z0-9+/]+=*$/.test(signature)) throw new Error("The Windows preview installer signature is missing or invalid.");
  const checksum = createHash("sha256").update(await readFile(installer)).digest("hex");
  const url = new URL(name, feed).href;
  const notes = `Windows x64 preview ${version}\n\nSource revision \`${revision}\`\n\nInstaller SHA-256 \`${checksum}\`.`;
  const manifest = {
    version,
    notes,
    pub_date: new Date().toISOString(),
    platforms: { "windows-x86_64-nsis": { signature, url } },
  };
  const output = dirname(installer);
  await writeFile(join(output, "latest.json"), JSON.stringify(manifest, null, 2) + "\n");
  await writeFile(join(output, "windows-preview-notes.md"), notes + "\n");
}

if (import.meta.main) {
  const [version, revision, installer] = process.argv.slice(2);
  await prepareManifest(version ?? "", revision ?? "", installer ?? "");
}
