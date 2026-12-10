import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isPhysicalPath, present } from "../hermes/profile-setup.mjs";

const axiomDigest = "sha256:59724db639fe977f032157fbaa3ee45b883a18bc152b6d0bc5e3b7ab9a337c9d";
const manifestDigest = "sha256:a98e6258cb1dcc5e6b0f32d8d0226253ee4f26ffc5b94c9c2c821e128bf09b03";
const manifestName = "axiom-bundle.json";
const installationId = ".axiom-install-instance";
const digest = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

export const bundledPolicy = fileURLToPath(new URL("../axiom/", import.meta.url));
export const packagedPolicyProblem = "The packaged Axiom policy is missing or invalid. Reinstall Praxis and try setup again.";
export const managedPolicyProblem = "The managed Axiom policy needs attention. Approve setup to repair a known installation, or restore the qualified policy if it was changed.";
export class DesktopPolicyError extends Error {}

async function policyFile(directory, path) {
  const file = join(directory, path);
  const info = await lstat(file);
  if (!info.isFile() || info.size > 1_048_576 || !await isPhysicalPath(file)) throw new Error("Invalid Axiom bundle file.");
  return readFile(file);
}

async function inventory(directory) {
  const bytes = await policyFile(directory, manifestName);
  const { digest: declared, ...metadata } = JSON.parse(bytes);
  // Axiom hashes the manifest metadata in its serialized property order.
  if (declared !== axiomDigest || digest(JSON.stringify(metadata)) !== axiomDigest) {
    throw new Error("Invalid Axiom bundle inventory.");
  }
  return { bytes, files: metadata.files };
}

export async function policyInstalled(directory) {
  try {
    const { bytes, files } = await inventory(directory);
    if (digest(bytes) !== manifestDigest) return false;
    for (const { path, digest: expected } of files) {
      if (digest(await policyFile(directory, path)) !== expected) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export const installedPolicyDirectory = (profileDirectory) => join(profileDirectory, "plugins", "axiom");

async function repairableFiles(target, source) {
  const installed = await inventory(target);
  const bundled = await inventory(source);
  if (digest(bundled.bytes) !== manifestDigest) throw new Error("Invalid packaged Axiom manifest.");
  const expected = new Map([[manifestName, bundled.bytes]]);
  for (const { path, digest: expectedDigest } of installed.files) {
    const original = await policyFile(source, path);
    if (digest(original) !== expectedDigest) throw new Error("Invalid packaged Axiom file.");
    expected.set(path, original);
  }

  // Hermes can add its installation identity and Python's bytecode cache after loading the plugin.
  const directories = new Set(["__pycache__"]);
  for (const path of expected.keys()) {
    for (let parent = dirname(path).replaceAll("\\", "/"); parent !== "."; parent = dirname(parent).replaceAll("\\", "/")) {
      directories.add(parent);
    }
  }
  const allowedRuntimeFile = /^(?:\.axiom-install-instance|__pycache__\/__init__\.cpython-\d+(?:\.opt-\d+)?\.pyc)$/;
  async function verifyTree(relative = "") {
    for (const entry of await readdir(join(target, relative), { withFileTypes: true })) {
      const path = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isDirectory() && directories.has(path) && await isPhysicalPath(join(target, path))) {
        await verifyTree(path);
      } else if (!entry.isFile() || (!expected.has(path) && !allowedRuntimeFile.test(path))) {
        throw new Error("Unrecognized Axiom bundle entry.");
      }
    }
  }
  await verifyTree();

  const repairs = [];
  for (const [path, original] of expected) {
    const current = await policyFile(target, path);
    if (current.equals(original)) continue;
    const windowsArchive = Buffer.from(original.toString("latin1").replace(/(?<!\r)\n/g, "\r\n"), "latin1");
    if (!current.equals(windowsArchive)) throw new Error("Unrecognized Axiom bundle contents.");
    repairs.push({ path, original, current });
  }
  return repairs;
}

export async function installDesktopPolicy(directory) {
  if (!await policyInstalled(bundledPolicy)) throw new DesktopPolicyError(packagedPolicyProblem);
  const target = installedPolicyDirectory(directory);
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    if (!await isPhysicalPath(dirname(target))) throw new Error("The plugin folder was redirected.");
    // Stage beside the plugin so an interrupted repair cannot leave extra files in its inventory.
    const stage = join(directory, `.praxis-policy-${randomUUID()}`);
    try {
      if (!await present(target)) {
        await cp(bundledPolicy, stage, { recursive: true, errorOnExist: true, force: false });
        if (!await policyInstalled(stage)) throw new Error("The staged Axiom policy is invalid.");
        await rename(stage, target);
      } else if (!await policyInstalled(target)) {
        const repairs = await repairableFiles(target, bundledPolicy);
        // Each replacement publishes verified bytes atomically. A retry can finish an interrupted repair.
        for (const { path, original, current } of repairs) {
          if (!(await policyFile(target, path)).equals(current)) throw new Error("The Axiom bundle changed during repair.");
          await writeFile(stage, original, { flag: "wx", mode: 0o600 });
          await rename(stage, join(target, path));
        }
      }
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
    if (!await policyInstalled(target)) throw new Error("The installed Axiom policy is invalid.");
  } catch {
    throw new DesktopPolicyError("Praxis could not repair the managed Axiom policy. Restore the qualified policy in the named Hermes profile and try setup again.");
  }
}
