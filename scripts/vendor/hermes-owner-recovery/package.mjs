import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

const pinFile = new URL("./pin.json", import.meta.url);
export const conditionalTriageOwnerPin = JSON.parse((await readFile(pinFile, "utf8")).replace(/^\uFEFF/, ""));
const ownerModule = "kanban_db.py";
const checkoutModule = "praxis_owner_checkout.py";
const archiveModule = "praxis_owner_archive.py";
const messageModule = "praxis_owner_message.py";
const helperSource = new URL("../../hermes-triage-recovery.py", import.meta.url);
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

export async function stageConditionalTriageOwner(setup) {
  const owner = join(setup, "vendor", "hermes-owner-recovery");
  await mkdir(owner, { recursive: true });
  for (const file of ["package.mjs", "pin.json", "owner-extension.py", "checkout-identity.py", "settled-archive.py", "worker-message.py"]) {
    await copyFile(new URL(file, import.meta.url), join(owner, file));
  }
  await copyFile(helperSource, join(setup, "hermes-triage-recovery.py"));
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
  for (const [file, hash] of Object.entries(pin.sourceSha256)) {
    if (![ownerModule, checkoutModule, archiveModule, messageModule].includes(file) && sha256(await readFile(join(directory, file))) !== hash) {
      throw new Error("A pinned Hermes owner dependency did not match.");
    }
  }
  const extension = (await readFile(new URL("./owner-extension.py", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  const modified = Buffer.concat([pristine, Buffer.from(`\n\n${extension}`)]);
  if (sha256(modified) !== pin.sourceSha256[ownerModule]) throw new Error("The reviewed Hermes owner source did not match.");
  const helper = (await readFile(helperSource, "utf8")).replace(/\r\n/g, "\n");
  if (sha256(helper) !== pin.helperSha256) throw new Error("The reviewed Hermes owner helper did not match.");
  const checkout = (await readFile(new URL("./checkout-identity.py", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  if (sha256(checkout) !== pin.sourceSha256[checkoutModule]) throw new Error("The reviewed checkout identity source did not match.");
  const archive = (await readFile(new URL("./settled-archive.py", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  if (sha256(archive) !== pin.sourceSha256[archiveModule]) throw new Error("The reviewed settled archive source did not match.");
  const message = (await readFile(new URL("./worker-message.py", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  if (sha256(message) !== pin.sourceSha256[messageModule]) throw new Error("The reviewed worker message source did not match.");
  await writeFile(join(directory, checkoutModule), checkout, { flag: "wx" });
  await writeFile(join(directory, archiveModule), archive, { flag: "wx" });
  await writeFile(join(directory, messageModule), message, { flag: "wx" });
  await copyFile(pinFile, join(source, "praxis-hermes-owner.json"), constants.COPYFILE_EXCL);
  await writeFile(join(source, "praxis-hermes-triage-recovery.py"), helper, { flag: "wx" });
  await writeFile(join(directory, ownerModule), modified);
}
