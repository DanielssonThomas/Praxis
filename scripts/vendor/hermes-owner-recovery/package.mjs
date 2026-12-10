import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

const pinFile = new URL("./pin.json", import.meta.url);
export const conditionalTriageOwnerPin = JSON.parse((await readFile(pinFile, "utf8")).replace(/^\uFEFF/, ""));
export const retainedWorkerOwnerPin = JSON.parse(await readFile(new URL("./retained-owner-7.json", import.meta.url), "utf8"));
const ownerModule = "kanban_db.py";
const checkoutModule = "praxis_owner_checkout.py";
const archiveModule = "praxis_owner_archive.py";
const messageModule = "praxis_owner_message.py";
const recoveryModule = "kanban_owner_recovery.py";
const reviewSources = new Map([
  [checkoutModule, "checkout-identity.py"], [archiveModule, "settled-archive.py"], [messageModule, "worker-message.py"],
  ["praxis_owner_stop.py", "worker-stop.py"], ["praxis_owner_stop_control.py", "worker-stop-control.py"],
]);
const helperSource = new URL("../../hermes/triage-recovery.py", import.meta.url);
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const normalizedSource = async (file) => (await readFile(new URL(file, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

export async function stageConditionalTriageOwner(setup) {
  const owner = join(setup, "vendor", "hermes-owner-recovery");
  await mkdir(owner, { recursive: true });
  for (const file of ["package.mjs", "pin.json", "retained-owner-7.json", "owner-extension.py", "worker-stop-reclaim.py", ...reviewSources.values()]) {
    await copyFile(new URL(file, import.meta.url), join(owner, file));
  }
  await mkdir(join(setup, "hermes"), { recursive: true });
  await copyFile(helperSource, join(setup, "hermes", "triage-recovery.py"));
}

// The caller owns a fresh extraction of the archive verified by the managed installer.
export async function prepareConditionalTriageOwner(source) {
  const pin = conditionalTriageOwnerPin;
  if (basename(source) !== `hermes-agent-${pin.upstreamRevision}`) {
    throw new Error("The owner package requires the pinned Hermes extraction.");
  }
  const directory = join(source, "hermes_cli");
  const pristine = await readFile(join(directory, ownerModule));
  if (sha256(pristine) !== pin.pristineOwnerSha256) throw new Error("The pristine Hermes source did not match.");
  const pristineRecovery = await readFile(join(directory, recoveryModule));
  if (sha256(pristineRecovery) !== pin.pristineRecoverySha256) throw new Error("The pristine Hermes reclaim owner did not match.");
  for (const [file, hash] of Object.entries(pin.sourceSha256)) {
    if (file !== ownerModule && file !== recoveryModule && !reviewSources.has(file) && sha256(await readFile(join(directory, file))) !== hash) {
      throw new Error("A pinned Hermes owner dependency did not match.");
    }
  }
  const extension = await normalizedSource("owner-extension.py");
  const modified = Buffer.concat([pristine, Buffer.from(`\n\n${extension}`)]);
  if (sha256(modified) !== pin.sourceSha256[ownerModule]) throw new Error("The reviewed Hermes owner source did not match.");
  const helper = (await readFile(helperSource, "utf8")).replace(/\r\n/g, "\n");
  if (sha256(helper) !== pin.helperSha256) throw new Error("The reviewed Hermes owner helper did not match.");
  const modifiedRecovery = Buffer.concat([pristineRecovery, Buffer.from(`\n\n${await normalizedSource("worker-stop-reclaim.py")}`)]);
  if (sha256(modifiedRecovery) !== pin.sourceSha256[recoveryModule]) throw new Error("The reviewed Hermes reclaim owner did not match.");
  const reviewed = await Promise.all([...reviewSources].map(async ([file, sourceFile]) => {
    const bytes = await normalizedSource(sourceFile);
    if (sha256(bytes) !== pin.sourceSha256[file]) throw new Error(`The reviewed Hermes owner source ${file} did not match.`);
    return [file, bytes];
  }));
  for (const [file, bytes] of reviewed) await writeFile(join(directory, file), bytes, { flag: "wx" });
  await copyFile(pinFile, join(source, "praxis-hermes-owner.json"), constants.COPYFILE_EXCL);
  await writeFile(join(source, "praxis-hermes-triage-recovery.py"), helper, { flag: "wx" });
  await writeFile(join(directory, ownerModule), modified);
  await writeFile(join(directory, recoveryModule), modifiedRecovery);
}
